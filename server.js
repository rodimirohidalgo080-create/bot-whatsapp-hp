/* ============================================================
   Bot de WhatsApp — Contenedores H&P
   ------------------------------------------------------------
   Recibe los mensajes que los lumpers/choferes mandan por
   WhatsApp (vía Twilio) con las fotos y el número de contenedor,
   y actualiza solo el sistema «Control H&P» en Firebase:

   - Las fotos se guardan en /fotosVL/<NUMERO>/<pushId>
     (FUERA de /vl, para no hacer pesado el sondeo de la página).
   - El registro del contenedor vive en /vl/contenedores,
     con los mismos campos que usa control-hp.html, más:
       fotos:    { <photoId>: true, ... }   (ids de /fotosVL)
       numFotos: <número total de fotos>

   Sin dependencias externas: solo módulos built-in de Node.
   Variables de entorno:
     PORT                 puerto a escuchar (def. 3000)
     TWILIO_ACCOUNT_SID   para descargar las fotos de Twilio
     TWILIO_AUTH_TOKEN    para descargar las fotos de Twilio
   ============================================================ */

'use strict';

var http = require('http');
var https = require('https');

var FIREBASE = 'https://articulosperdidos-66aa6-default-rtdb.firebaseio.com';
var PUERTO = process.env.PORT || 3000;
var TWILIO_SID = process.env.TWILIO_ACCOUNT_SID || '';
var TWILIO_TOKEN = process.env.TWILIO_AUTH_TOKEN || '';

/* ---------- Utilidades ---------- */

function pad2(n) { return (n < 10 ? '0' : '') + n; }

/* Fecha de hoy (AAAA-MM-DD) en America/Los_Angeles */
function hoyLA() {
  try {
    var partes = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles',
      year: 'numeric', month: '2-digit', day: '2-digit'
    }).formatToParts(new Date());
    var y = '', m = '', d = '';
    for (var i = 0; i < partes.length; i++) {
      if (partes[i].type === 'year') y = partes[i].value;
      if (partes[i].type === 'month') m = partes[i].value;
      if (partes[i].type === 'day') d = partes[i].value;
    }
    if (y && m && d) return y + '-' + m + '-' + d;
  } catch (e) { /* sigue con el respaldo */ }
  var ahora = new Date();
  return ahora.getFullYear() + '-' + pad2(ahora.getMonth() + 1) + '-' + pad2(ahora.getDate());
}

/* Sello «AAAA-MM-DD HH:MM» en hora de Los Ángeles (para creadoCuando) */
function selloLA() {
  try {
    var partes = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hour12: false
    }).formatToParts(new Date());
    var v = {};
    for (var i = 0; i < partes.length; i++) v[partes[i].type] = partes[i].value;
    if (v.year) {
      var hh = v.hour === '24' ? '00' : v.hour;
      return v.year + '-' + v.month + '-' + v.day + ' ' + hh + ':' + v.minute;
    }
  } catch (e) { /* sigue con el respaldo */ }
  var a = new Date();
  return hoyLA() + ' ' + pad2(a.getHours()) + ':' + pad2(a.getMinutes());
}

/* Normaliza un número de contenedor: mayúsculas, sin espacios ni guiones */
function normalizarNumero(s) {
  return String(s || '').toUpperCase().replace(/[\s\-]+/g, '');
}

/* Busca el número de contenedor (4 letras + 7 dígitos) en el texto */
function extraerContenedor(texto) {
  var limpio = String(texto || '').toUpperCase().replace(/[\s\-]+/g, '');
  var m = limpio.match(/[A-Z]{4}[0-9]{7}/);
  return m ? m[0] : null;
}

/* ---------- HTTP genérico (Firebase y descarga de fotos) ---------- */

/* Petición que devuelve el cuerpo como texto. opts: {metodo, headers, cuerpo, timeout} */
function peticion(urlStr, opts, cb) {
  opts = opts || {};
  var u;
  try { u = new URL(urlStr); } catch (e) { cb(new Error('URL inválida: ' + urlStr)); return; }
  var lib = u.protocol === 'https:' ? https : http;
  var req = lib.request({
    hostname: u.hostname,
    port: u.port || (u.protocol === 'https:' ? 443 : 80),
    path: u.pathname + u.search,
    method: opts.metodo || 'GET',
    headers: opts.headers || {}
  }, function (res) {
    var chunks = [];
    res.on('data', function (c) { chunks.push(c); });
    res.on('end', function () {
      cb(null, res.statusCode, Buffer.concat(chunks), res.headers || {});
    });
  });
  req.on('error', function (e) { cb(e); });
  req.setTimeout(opts.timeout || 10000, function () {
    req.destroy(new Error('Tiempo de espera agotado'));
  });
  if (opts.cuerpo) req.write(opts.cuerpo);
  req.end();
}

/* Firebase REST: fb('GET', '/vl/contenedores', null, function(err, status, json){}) */
function fb(metodo, ruta, cuerpo, cb) {
  var headers = {};
  var payload = null;
  if (cuerpo !== null && cuerpo !== undefined) {
    payload = JSON.stringify(cuerpo);
    headers['Content-Type'] = 'application/json';
  }
  peticion(FIREBASE + ruta + '.json', { metodo: metodo, headers: headers, cuerpo: payload }, function (err, status, buf) {
    if (err) { cb(err); return; }
    var json = null;
    try { json = JSON.parse(buf.toString('utf8')); } catch (e) { json = null; }
    cb(null, status, json);
  });
}

/* Descarga una foto de Twilio y la devuelve como data URL (base64).
   Si no se puede descargar (sin credenciales, error, etc.), llama
   con (null, null) y el llamador guarda la URL como respaldo. */
function descargarFoto(mediaUrl, contentType, cb) {
  var headers = {};
  if (TWILIO_SID && TWILIO_TOKEN) {
    headers['Authorization'] = 'Basic ' + Buffer.from(TWILIO_SID + ':' + TWILIO_TOKEN).toString('base64');
  }
  var intentos = 0;
  function ir(u) {
    intentos++;
    peticion(u, { metodo: 'GET', headers: headers, timeout: 8000 }, function (err, status, buf, respHeaders) {
      if (err) { cb(null, null); return; }
      /* Twilio redirige a donde guarda el archivo: seguir la redirección */
      if ((status === 301 || status === 302 || status === 303 || status === 307 || status === 308) && respHeaders.location && intentos <= 5) {
        ir(respHeaders.location);
        return;
      }
      if (status < 200 || status >= 300 || !buf || !buf.length) { cb(null, null); return; }
      var tipo = contentType || respHeaders['content-type'] || 'image/jpeg';
      cb(null, 'data:' + tipo + ';base64,' + buf.toString('base64'));
    });
  }
  ir(mediaUrl);
}

/* ---------- Lógica del webhook ---------- */

function responderTwiml(res, mensaje) {
  var xml = '<?xml version="1.0" encoding="UTF-8"?>' +
    '<Response><Message>' + mensaje + '</Message></Response>';
  res.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-8' });
  res.end(xml);
}

function procesarMensaje(form, res) {
  var from = form.From || '';
  var body = form.Body || '';
  var numMedia = parseInt(form.NumMedia || '0', 10) || 0;

  var numero = extraerContenedor(body);
  if (!numero) {
    responderTwiml(res, 'No encontré el número de contenedor. ' +
      'Manda la foto junto con el número de contenedor (ejemplo: MSKU1234567).');
    return;
  }

  var fechaHoy = hoyLA();

  /* 1) Mapa de teléfonos → nombre de lumper */
  fb('GET', '/vl/config/lumpers', null, function (errL, stL, lumpers) {
    var lumper = 'WhatsApp';
    if (!errL && lumpers && from && lumpers[from]) lumper = String(lumpers[from]);

    /* 2) Buscar si hoy ya existe un registro de este contenedor */
    fb('GET', '/vl/contenedores', null, function (errC, stC, contenedores) {
      if (errC || stC !== 200) {
        responderTwiml(res, 'Hubo un problema guardando el contenedor ' + numero + '. Intenta de nuevo.');
        return;
      }
      contenedores = contenedores || {};
      var idExistente = null;
      for (var id in contenedores) {
        var c = contenedores[id];
        if (c && c.fecha === fechaHoy && normalizarNumero(c.numero) === numero) { idExistente = id; break; }
      }

      function seguirConRegistro(contId) {
        /* 3) Guardar cada foto en /fotosVL/<numero>/<pushId> */
        var urls = [];
        for (var i = 0; i < numMedia; i++) {
          if (form['MediaUrl' + i]) {
            urls.push({ url: form['MediaUrl' + i], tipo: form['MediaContentType' + i] || '' });
          }
        }
        if (!urls.length) {
          /* Mensaje sin fotos: solo se registró/confirmó el contenedor */
          var actual0 = contenedores[contId] || {};
          var total0 = actual0.numFotos || 0;
          responderTwiml(res, '✅ Contenedor ' + numero + ' registrado. Total en el sistema: ' + total0 + ' foto(s).');
          return;
        }
        var fotoIds = [];
        var pendientes = urls.length;
        var falloFoto = false;
        urls.forEach(function (f) {
          descargarFoto(f.url, f.tipo, function (errD, dataUrl) {
            var registroFoto = { ts: Date.now(), from: from };
            if (dataUrl) { registroFoto.data = dataUrl; }
            else { registroFoto.data = f.url; } /* respaldo: la URL tal cual */
            fb('POST', '/fotosVL/' + numero, registroFoto, function (errF, stF, respF) {
              if (errF || !respF || !respF.name) { falloFoto = true; }
              else { fotoIds.push(respF.name); }
              pendientes--;
              if (pendientes === 0) terminar(fotoIds, contId, falloFoto);
            });
          });
        });
      }

      function terminar(fotoIds, contId, falloFoto) {
        /* 4) Sumar las fotos nuevas al registro del contenedor */
        fb('GET', '/vl/contenedores/' + contId, null, function (errG, stG, actual) {
          actual = actual || {};
          var fotos = actual.fotos || {};
          for (var i = 0; i < fotoIds.length; i++) fotos[fotoIds[i]] = true;
          var total = 0;
          for (var k in fotos) total++;
          var parche = { fotos: fotos, numFotos: total };
          fb('PATCH', '/vl/contenedores/' + contId, parche, function (errP) {
            if (errP || falloFoto) {
              responderTwiml(res, 'Contenedor ' + numero + ': se guardó el registro, pero alguna foto falló. Total en el sistema: ' + total + '.');
            } else {
              responderTwiml(res, '✅ Contenedor ' + numero + ' registrado: ' +
                fotoIds.length + ' foto(s). Total en el sistema: ' + total + '.');
            }
          });
        });
      }

      if (idExistente) {
        seguirConRegistro(idExistente);
      } else {
        /* Crear el registro con los mismos campos que usa control-hp.html */
        var nuevo = {
          numero: numero,
          carga: '',
          fecha: fechaHoy,
          puerta: '',
          operacion: 'Descarga',
          lumper: lumper,
          chofer: '',
          destino: '',
          sello: '',
          notas: 'Reportado por WhatsApp',
          estado: 'Reportado',
          creadoPor: 'WhatsApp',
          creadoCuando: selloLA(),
          fotos: {},
          numFotos: 0
        };
        fb('POST', '/vl/contenedores', nuevo, function (errN, stN, respN) {
          if (errN || !respN || !respN.name) {
            responderTwiml(res, 'Hubo un problema guardando el contenedor ' + numero + '. Intenta de nuevo.');
            return;
          }
          contenedores[respN.name] = nuevo;
          seguirConRegistro(respN.name);
        });
      }
    });
  });
}

/* ---------- Servidor ---------- */

var servidor = http.createServer(function (req, res) {
  var ruta = new URL(req.url, 'http://localhost').pathname;

  if (req.method === 'GET' && ruta === '/') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bot de contenedores H&P activo');
    return;
  }

  if (req.method === 'POST' && ruta === '/webhook') {
    var chunks = [];
    var totalBytes = 0;
    req.on('data', function (c) {
      totalBytes += c.length;
      if (totalBytes > 5 * 1024 * 1024) { req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', function () {
      var texto = Buffer.concat(chunks).toString('utf8');
      var params = new URLSearchParams(texto);
      var form = {};
      params.forEach(function (v, k) { form[k] = v; });
      try {
        procesarMensaje(form, res);
      } catch (e) {
        responderTwiml(res, 'Hubo un problema con tu mensaje. Intenta de nuevo.');
      }
    });
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('No encontrado');
});

servidor.listen(PUERTO, function () {
  console.log('Bot de contenedores H&P escuchando en el puerto ' + PUERTO);
});
