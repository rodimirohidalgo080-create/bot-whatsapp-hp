/* ============================================================
   Bot de WhatsApp — Contenedores H&P
   ------------------------------------------------------------
   Recibe los mensajes que los lumpers/choferes mandan por
   WhatsApp (vía Twilio) y actualiza solo el sistema
   «Control H&P» en Firebase:

   - Las fotos se guardan en /fotosVL/<NUMERO>/<pushId>
     (FUERA de /vl, para no hacer pesado el sondeo de la página).
   - El registro del contenedor vive en /vl/contenedores,
     con los mismos campos que usa control-hp.html, más:
       fotos:    { <photoId>: true, ... }   (ids de /fotosVL)
       numFotos: <número total de fotos>

   Flujo «estricto» (v3 — LEE LAS FOTOS):
   - El bot lee el número de contenedor DESDE LA FOTO (OCR con
     validación del dígito verificador ISO 6346; ver
     ocr-numero.js). Si la foto de la puerta trae el número, se
     registra solo.
   - TODAS las fotos del mismo remitente se guardan JUNTAS en el
     mismo contenedor: la foto del candado/sello no trae número,
     así que queda PENDIENTE (/fotosPendientes/<remitente>) y se
     junta sola cuando el número se conoce (por otra foto o por
     un mensaje de texto), dentro de las siguientes 12 horas.
   - Si ninguna foto trae número legible, el bot pide el número
     UNA vez por tanda (sin el número, nada se registra).
   - El webhook responde de inmediato y el procesamiento es
     asíncrono; las respuestas se mandan por la API de Twilio.

   Variables de entorno:
     PORT                 puerto a escuchar (def. 3000)
     TWILIO_ACCOUNT_SID   descargar fotos + mandar respuestas
     TWILIO_AUTH_TOKEN    descargar fotos + mandar respuestas
     TWILIO_WHATSAPP_FROM número del bot (def. whatsapp:+19093613495)
   ============================================================ */

'use strict';

var http = require('http');
var https = require('https');
var path = require('path');
var crypto = require('crypto');
var fs = require('fs');

/* La extracción del número desde el texto OCR vive en
   ocr-numero.js; la lectura de la foto, en ocr-foto.js. */

var FIREBASE = 'https://articulosperdidos-66aa6-default-rtdb.firebaseio.com';
var PUERTO = process.env.PORT || 3000;
var TWILIO_SID = process.env.TWILIO_ACCOUNT_SID || '';
var TWILIO_TOKEN = process.env.TWILIO_AUTH_TOKEN || '';
var TWILIO_FROM = process.env.TWILIO_WHATSAPP_FROM || 'whatsapp:+19093613495';
/* Avisos de H&P Connect: cada registro nuevo y el resumen de la noche van a Rodimiro */
var AVISO_DUENO = process.env.AVISO_DUENO || 'whatsapp:+19092069970';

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

/* Clave segura para rutas de Firebase a partir del remitente */
function claveRemitente(from) {
  return String(from || '').replace(/[^A-Za-z0-9]+/g, '_');
}

/* Puerta del muelle: viene como «Puerta 11» o como un caption/texto
   que es SOLO el número (ej. «15» = se descargó en la puerta 15) */
function extraerPuerta(texto) {
  var t = String(texto || '').trim();
  var m = t.match(/puerta\s*#?\s*(\d{1,3})/i);
  if (m) return m[1];
  if (/^\d{1,3}$/.test(t)) return t;
  return '';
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
  req.setTimeout(opts.timeout || 15000, function () {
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

/* Descarga una foto de Twilio: cb({buffer, tipo, dataUrl}) o cb(null)
   si no se pudo (sin credenciales, error, etc.). */
function descargarFoto(mediaUrl, contentType, cb) {
  var headers = {};
  if (TWILIO_SID && TWILIO_TOKEN) {
    headers['Authorization'] = 'Basic ' + Buffer.from(TWILIO_SID + ':' + TWILIO_TOKEN).toString('base64');
  }
  var intentos = 0;
  function ir(u) {
    intentos++;
    peticion(u, { metodo: 'GET', headers: headers, timeout: 12000 }, function (err, status, buf, respHeaders) {
      if (err) { cb(null); return; }
      /* Twilio redirige a donde guarda el archivo: seguir la redirección */
      if ((status === 301 || status === 302 || status === 303 || status === 307 || status === 308) && respHeaders.location && intentos <= 5) {
        ir(respHeaders.location);
        return;
      }
      if (status < 200 || status >= 300 || !buf || !buf.length) { cb(null); return; }
      var tipo = contentType || respHeaders['content-type'] || 'image/jpeg';
      cb({
        buffer: buf, tipo: tipo,
        dataUrl: 'data:' + tipo + ';base64,' + buf.toString('base64'),
        hash: crypto.createHash('md5').update(buf).digest('hex')
      });
    });
  }
  ir(mediaUrl);
}

/* ---------- Respuestas por la API de Twilio ---------- */

/* Manda un WhatsApp al remitente y deja copia en
   /vl/ultimasRespuestas/<remitente> (para depurar). */
function enviarRespuesta(from, mensaje) {
  fb('PATCH', '/vl/ultimasRespuestas/' + claveRemitente(from),
    { texto: mensaje, ts: Date.now(), from: from }, function () {});
  if (!TWILIO_SID || !TWILIO_TOKEN) {
    console.log('[sin credenciales Twilio] Respuesta para ' + from + ': ' + mensaje);
    return;
  }
  var cuerpo = new URLSearchParams({ From: TWILIO_FROM, To: from, Body: mensaje }).toString();
  peticion('https://api.twilio.com/2010-04-01/Accounts/' + TWILIO_SID + '/Messages.json', {
    metodo: 'POST',
    headers: {
      'Authorization': 'Basic ' + Buffer.from(TWILIO_SID + ':' + TWILIO_TOKEN).toString('base64'),
      'Content-Type': 'application/x-www-form-urlencoded',
      'Content-Length': Buffer.byteLength(cuerpo)
    },
    cuerpo: cuerpo
  }, function (err, status) {
    if (err || status >= 300) console.log('Error mandando respuesta a ' + from + ': ' + (err ? err.message : 'HTTP ' + status));
  });
}

/* ---------- OCR (lee el número desde la foto) ---------- */

var leerNumeroDeFoto = require('./ocr-foto').leerNumeroDeFoto;
var extraerCargaTexto = require('./ocr-carga').extraerCargaTexto;

/* ---------- Lógica principal ---------- */

/* ---------- Registro de nombre la primera vez ----------
   La primera vez que un número manda algo, el bot saluda y pide
   su nombre. El nombre se guarda en /vl/config/lumpers (el mismo
   mapa teléfono→nombre que usa el registro de contenedores), así
   sus registros salen con su nombre y no como «WhatsApp». */
function nombreValido(texto) {
  var t = String(texto || '').trim().replace(/\s+/g, ' ');
  if (t.length < 3 || t.length > 40) return null;
  if (/\d/.test(t)) return null;
  if (!/^[A-Za-zÁÉÍÓÚÜÑáéíóúüñ' -]+$/.test(t)) return null;
  var bajo = t.toLowerCase();
  var noSonNombre = ['ok', 'okay', 'si', 'sí', 'no', 'hola', 'gracias', 'buenas', 'buenos dias', 'buenas tardes', 'hello', 'hi', 'ya', 'sale', 'va', 'orale', 'órale', 'bien', 'mal'];
  if (noSonNombre.indexOf(bajo) >= 0) return null;
  return t.split(' ').map(function (w) { return w ? w.charAt(0).toUpperCase() + w.slice(1).toLowerCase() : w; }).join(' ');
}

/* ---------- Reporte para Mario (comando del dueño) ----------
   Rodimiro escribe «REPORTE MARIO» al bot y el bot le envía a Mario
   el reporte guardado en /vl/reporteMario, en partes de <=1400
   caracteres, y le confirma al dueño si se envió o qué falló. */
var MARIO_WHATSAPP = 'whatsapp:+19098198536';
function partirTexto(texto, max) {
  var partes = [], actual = '';
  var lineas = String(texto || '').split('\n');
  for (var i = 0; i < lineas.length; i++) {
    var ln = lineas[i];
    while (ln.length > max) {
      if (actual) { partes.push(actual); actual = ''; }
      partes.push(ln.slice(0, max)); ln = ln.slice(max);
    }
    if (actual && (actual.length + 1 + ln.length) > max) { partes.push(actual); actual = ln; }
    else actual = actual ? actual + '\n' + ln : ln;
  }
  if (actual) partes.push(actual);
  return partes;
}
function enviarTwilioConEstado(to, mensaje, cb, mediaUrl) {
  fb('PATCH', '/vl/ultimasRespuestas/' + claveRemitente(to), { texto: mensaje, ts: Date.now(), from: to }, function () {});
  if (!TWILIO_SID || !TWILIO_TOKEN) { cb(new Error('sin credenciales Twilio'), 0); return; }
  var params = { From: TWILIO_FROM, To: to, Body: mensaje };
  if (mediaUrl) params.MediaUrl = mediaUrl;
  var cuerpo = new URLSearchParams(params).toString();
  peticion('https://api.twilio.com/2010-04-01/Accounts/' + TWILIO_SID + '/Messages.json', {
    metodo: 'POST',
    headers: {
      'Authorization': 'Basic ' + Buffer.from(TWILIO_SID + ':' + TWILIO_TOKEN).toString('base64'),
      'Content-Type': 'application/x-www-form-urlencoded',
      'Content-Length': Buffer.byteLength(cuerpo)
    },
    cuerpo: cuerpo
  }, function (err, status) { cb(err, status); });
}
function enviarReporteMario() {
  fb('GET', '/reporteMario', null, function (e, s, rep) {
    if (!rep || !rep.texto) { enviarRespuesta(AVISO_DUENO, '⚠️ No hay reporte cargado para Mario.'); return; }
    var intro = 'WMS 定时任务配置报告 / Reporte de tareas programadas configuradas — HIGO[美西LA01仓] · 2026-12-14. Archivo adjunto / Attached file 📎';
    var urlPdf = 'https://bot-whatsapp-hp.onrender.com/reporte-tareas.pdf';
    enviarTwilioConEstado(MARIO_WHATSAPP, intro, function (errI, stI) {
      if (errI || stI >= 300) { confirmarMario('despacho falló: ' + (errI ? String(errI.message || errI) : ('HTTP ' + stI)), 0); return; }
      enviarTwilioConEstado(MARIO_WHATSAPP, '📄 Reporte_Tareas_Configuradas.pdf', function (errP, stP) {
        if (!errP && stP < 300) { confirmarMario('', 0); return; }
        // El PDF no salió: se manda el reporte en texto, en partes
        var partes = partirTexto(rep.texto, 1400);
        var i = 0, fallo = '';
        (function sig() {
          if (i >= partes.length) { confirmarMario(fallo, partes.length); return; }
          enviarTwilioConEstado(MARIO_WHATSAPP, partes[i], function (err, status) {
            if ((err || status >= 300) && !fallo) fallo = err ? String(err.message || err) : ('HTTP ' + status);
            i++; sig();
          });
        })();
      }, urlPdf);
    });
    function confirmarMario(fallo, partesTexto) {
      fb('PATCH', '/reporteMario', { enviado: Date.now(), pdf: !partesTexto, partes: partesTexto, error: fallo }, function () {});
      if (fallo) { enviarRespuesta(AVISO_DUENO, '❌ No se pudo despachar el reporte a Mario (' + fallo + ').'); return; }
      fb('GET', '/vl/config/lumpers', null, function (eL, sL, lump) {
        var yaEscribio = !!(lump && lump[MARIO_WHATSAPP]);
        var msg = partesTexto ? ('✅ El PDF no salió; despaché el reporte a Mario en texto, ' + partesTexto + ' mensajes (Twilio aceptó el envío).') : '✅ Reporte despachado a Mario con el PDF adjunto (Twilio aceptó el envío).';
        if (!yaEscribio) msg += ' ⚠️ OJO: Mario nunca le ha escrito al bot y WhatsApp puede NO entregar mensajes así. Si no le llega, dile que le mande un «hola» al bot y vuelve a mandar REPORTE MARIO.';
        enviarRespuesta(AVISO_DUENO, msg);
      });
    }
  });
}

function procesarMensaje(form) {
  var from = form.From || '';
  var body = form.Body || '';
  if (!from) { procesarMensajeInterno(form); return; }
  if (from === AVISO_DUENO) {
    var cmdMario = String(body || '').trim().toLowerCase().replace(/\s+/g, ' ');
    if (cmdMario === 'reporte mario' || cmdMario === 'enviar reporte' || cmdMario === 'reporte para mario') { enviarReporteMario(); return; }
    procesarMensajeInterno(form); return;
  }
  var numMedia = parseInt(form.NumMedia || '0', 10) || 0;
  var numeroTexto0 = extraerContenedor(body);
  var puertaTexto0 = extraerPuerta(body);
  var cargaTexto0 = extraerCargaTexto(body);
  var RUTA_META0 = '/vl/pendientes/' + claveRemitente(from);
  fb('GET', '/vl/config/lumpers', null, function (eL, sL, lumpers) {
    lumpers = lumpers || {};
    if (lumpers[from]) { procesarMensajeInterno(form); return; }
    fb('GET', RUTA_META0, null, function (eM, sM, meta) {
      meta = meta || {};
      var esTextoPlano = !numMedia && !numeroTexto0 && !puertaTexto0 && !cargaTexto0;
      if (meta.esperandoNombre && esTextoPlano) {
        var nombre = nombreValido(body);
        if (nombre) {
          var mapa = {}; mapa[from] = nombre;
          fb('PATCH', '/vl/config/lumpers', mapa, function () {});
          fb('PATCH', RUTA_META0, { esperandoNombre: false, nombre: nombre }, function () {});
          enviarRespuesta(from, '✅ ¡Gracias, ' + nombre + '! Ya quedaste registrado en el sistema H&P. De aquí en adelante, tus contenedores y cargas saldrán con tu nombre. 📦');
        } else {
          enviarRespuesta(from, 'Casi — para registrarte necesito tu nombre (sin números). Escríbelo así, por ejemplo: Juan Pérez');
        }
        return;
      }
      if (!meta.saludoEnviado) {
        fb('PATCH', RUTA_META0, { esperandoNombre: true, saludoEnviado: Date.now() }, function () {});
        enviarRespuesta(from, '👋 ¡Hola! Gracias por usar el sistema H&P.\nEs la primera vez que registras desde este número. Para que tus contenedores salgan con TU nombre en el sistema (y no como «WhatsApp»), dime tu nombre, por favor.\nEjemplo: Juan Pérez');
      }
      procesarMensajeInterno(form);
    });
  });
}

function procesarMensajeInterno(form) {
  var from = form.From || '';
  var body = form.Body || '';
  var numMedia = parseInt(form.NumMedia || '0', 10) || 0;

  var urls = [];
  for (var i = 0; i < numMedia; i++) {
    if (form['MediaUrl' + i]) {
      urls.push({ url: form['MediaUrl' + i], tipo: form['MediaContentType' + i] || '' });
    }
  }

  var numeroTexto = extraerContenedor(body);
  var puertaTexto = extraerPuerta(body);
  var fechaHoy = hoyLA();
  var claveFrom = claveRemitente(from);
  var RUTA_PEND_FOTOS = '/fotosPendientes/' + claveFrom;
  var RUTA_PEND_META = '/vl/pendientes/' + claveFrom;

  function guardarRegistroFoto(rutaBase, registro, cb) {
    fb('POST', rutaBase, registro, function (errF, stF, respF) {
      cb((errF || !respF || !respF.name) ? null : respF.name);
    });
  }

  /* Aviso de «mándame el número», máximo 1 vez cada 3 minutos por remitente */
  function avisarFaltaNumero(cuantas) {
    fb('GET', RUTA_PEND_META, null, function (eM, sM, meta) {
      meta = meta || {};
      var ahora = Date.now();
      if (ahora - (meta.ultimoAviso || 0) > 3 * 60 * 1000) {
        fb('PATCH', RUTA_PEND_META, { ultimoAviso: ahora }, function () {});
        enviarRespuesta(from, '📸 Recibí ' + cuantas + ' foto(s), pero no les pude leer el número de contenedor ni el de la lista de carga. Mándame el número en un mensaje de texto (ejemplo: ZCSU7448281 o 13151LD) y junto tus fotos. Sin el número, NO se registran.');
      } else {
        enviarRespuesta(from, '📸 Foto guardada. Sigo esperando el número de contenedor.');
      }
    });
  }

  /* Guarda las fotos (ya descargadas) como pendientes del remitente */
  function guardarPendientes(descargadas, cb) {
    var validas = descargadas.filter(function (d) { return d; });
    if (!validas.length) { cb(0); return; }
    var quedan = validas.length, guardadas = 0;
    validas.forEach(function (d) {
      guardarRegistroFoto(RUTA_PEND_FOTOS, { ts: Date.now(), from: from, data: d.dataUrl, hash: d.hash || '' }, function (id) {
        if (id) guardadas++;
        if (--quedan === 0) cb(guardadas);
      });
    });
  }

  /* --- Mensaje con fotos --- */
  if (urls.length) {
    /* Descargar todas las fotos del mensaje */
    var descargadas = new Array(urls.length);
    var qDesc = urls.length;
    urls.forEach(function (f, idx) {
      descargarFoto(f.url, f.tipo, function (d) {
        descargadas[idx] = d;
        if (--qDesc === 0) trasDescarga();
      });
    });

    function trasDescarga() {
      if (numeroTexto) {
        registrarConNumero(numeroTexto, descargadas);
        return;
      }
      var numeroCargaTexto = extraerCargaTexto(body);
      if (numeroCargaTexto) {
        registrarCarga(numeroCargaTexto, descargadas, null);
        return;
      }
      /* Sin número en el texto: leerlo de las fotos, una por una */
      var idx = 0;
      var patronVisto = false;
      function siguiente() {
        if (idx >= descargadas.length) {
          /* Ninguna foto trajo número válido.
             - Si alguna foto SÍ trae el patrón de un número pintado
               (es la PUERTA de un contenedor nuevo que no se pudo
               leer), JAMÁS se pega al contenedor anterior: queda
               pendiente y se pide el número.
             - Si ninguna trae patrón (es el candado/sello), se
               intenta juntarla con el contenedor que ESTE remitente
               registró en los últimos minutos. Si no hay registro
               tan reciente, la foto queda pendiente. */
          if (patronVisto) {
            guardarPendientes(descargadas, function (n) {
              if (n > 0) avisarFaltaNumero(n);
              else enviarRespuesta(from, 'No pude descargar tu(s) foto(s). Intenta de nuevo.');
            });
            return;
          }
          intentarAdjuntarAReciente(descargadas, function (adjunto) {
            if (adjunto) return;
            guardarPendientes(descargadas, function (n) {
              if (n > 0) avisarFaltaNumero(n);
              else enviarRespuesta(from, 'No pude descargar tu(s) foto(s). Intenta de nuevo.');
            });
          });
          return;
        }
        var d = descargadas[idx++];
        if (!d) { siguiente(); return; }
        leerNumeroDeFoto(d.buffer, function (resFoto) {
          if (resFoto && resFoto.patron) patronVisto = true;
          if (resFoto && resFoto.numero) registrarConNumero(resFoto.numero, descargadas);
          else if (resFoto && resFoto.carga && resFoto.carga.numero) registrarCarga(resFoto.carga.numero, descargadas, resFoto.carga);
          else siguiente();
        });
      }
      siguiente();
    }
    return;
  }

  /* --- Mensaje de solo texto --- */
  if (!numeroTexto) {
    /* ¿El texto es solo el número de PUERTA? Se anota en el
       contenedor que este remitente registró hace poco. */
    if (puertaTexto) {
      asignarPuertaAReciente(puertaTexto);
      return;
    }
    var numCargaSolo = extraerCargaTexto(body);
    if (numCargaSolo) {
      registrarCarga(numCargaSolo, [], null);
      return;
    }
    enviarRespuesta(from, 'No encontré el número de contenedor ni el de la lista de carga. ' +
      'Manda la foto junto con el número (ejemplos: MSKU1234567 o 13151LD).');
    return;
  }
  registrarConNumero(numeroTexto, []);

  /* Anota la puerta en el último registro (contenedor o carga)
     que este remitente haya hecho en los últimos 30 minutos */
  function asignarPuertaAReciente(puerta) {
    fb('GET', '/vl/ultimoRegistro/' + claveFrom, null, function (eR, sR, ultR) {
      if (!eR && ultR && ultR.numero && (Date.now() - (ultR.ts || 0)) <= 30 * 60 * 1000) {
        anotar(ultR, ultR.tipo === 'carga' ? 'la carga' : 'el contenedor');
        return;
      }
      fb('GET', '/vl/ultimoContenedor/' + claveFrom, null, function (eU, sU, ult) {
        if (eU || !ult || !ult.numero || (Date.now() - (ult.ts || 0)) > 30 * 60 * 1000) {
          enviarRespuesta(from, 'El número ' + puerta + ' lo tomo como la PUERTA, pero no tienes ningún contenedor ni carga reciente registrada. Primero manda la foto.');
          return;
        }
        anotar(ult, 'el contenedor');
      });
    });
    function anotar(ult, etiqueta) {
      fb('PATCH', '/vl/contenedores/' + ult.contId, { puerta: puerta }, function (eP) {
        if (eP) { enviarRespuesta(from, 'No pude anotar la puerta ' + puerta + '. Intenta de nuevo.'); return; }
        enviarRespuesta(from, '✅ Puerta ' + puerta + ' registrada para ' + etiqueta + ' ' + ult.numero + '.');
      });
    }
  }

  /* Notas de una carga con lo que el OCR sacó de la lista */
  function notasDeCarga(datos) {
    var partes = [];
    if (datos && datos.tipo) partes.push('Tipo: ' + datos.tipo);
    if (datos && datos.totales && datos.totales.length) partes.push(datos.totales.join(' / '));
    partes.push('Reportado por WhatsApp');
    return partes.join(' · ');
  }

  /* Una CARGA (traila) se registra igual que un contenedor, pero
     con operación «Carga» y el número de la Loading List. */
  function registrarCarga(numero, descargadasMsg, datos) {
    registrarConNumero(numero, descargadasMsg, {
      operacion: 'Carga',
      destino: (datos && datos.destino) || '',
      tipoCarga: (datos && datos.tipo) || '',
      notas: notasDeCarga(datos)
    });
  }

  /* Con el número conocido: rescata pendientes, guarda las fotos
     del mensaje y crea/actualiza el registro del contenedor.
     opcCarga: cuando es una carga, {operacion, destino, notas}. */
  function registrarConNumero(numero, descargadasMsg, opcCarga) {
    fb('GET', RUTA_PEND_FOTOS, null, function (errPend, stPend, pendFotos) {
      var entradas = [];
      if (!errPend && pendFotos) {
        for (var pid in pendFotos) {
          var pf = pendFotos[pid];
          if (pf && pf.data && (Date.now() - (pf.ts || 0)) < 12 * 60 * 60 * 1000) entradas.push(pf);
        }
      }
      var rescatadas = [];
      function trasRescate() {
        if (entradas.length) fb('DELETE', RUTA_PEND_FOTOS, null, function () {});
        guardarFotosDelMensaje(numero, descargadasMsg, function (idsMsg, fallo, dups) {
          flujoPrincipal(numero, rescatadas.concat(idsMsg), fallo, puertaTexto, dups, opcCarga || null);
        });
      }
      if (!entradas.length) { trasRescate(); return; }
      var q = entradas.length;
      entradas.forEach(function (pf) {
        guardarRegistroFoto('/fotosVL/' + numero, { ts: pf.ts || Date.now(), from: pf.from || from, data: pf.data, hash: pf.hash || '' }, function (idR) {
          if (idR) rescatadas.push(idR);
          if (--q === 0) trasRescate();
        });
      });
    });
  }

  /* Junta las fotos SIN patrón (el candado) con el último
     contenedor que este remitente registró en los últimos
     4 minutos — la misma tanda. Una tanda nueva llega mucho
     después; con 30 minutos, la puerta de un contenedor nuevo
     se pegaba al anterior (pasó con MSMU6993610 el 2026-12-12).
     cb(true) si se juntaron. */
  function intentarAdjuntarAReciente(descargadasMsg, cb) {
    /* Primero el registro más reciente del remitente (puede ser
       una CARGA: la foto de la traila se junta a su carga); si no
       hay, el último contenedor (compatibilidad). */
    fb('GET', '/vl/ultimoRegistro/' + claveFrom, null, function (eR, sR, ultR) {
      if (!eR && ultR && ultR.numero && (Date.now() - (ultR.ts || 0)) <= 4 * 60 * 1000) {
        adjuntar(ultR.numero, ultR.tipo === 'carga' ? 'Carga' : 'Descarga', ultR.tipo === 'carga' ? 'la carga' : 'el contenedor');
        return;
      }
      fb('GET', '/vl/ultimoContenedor/' + claveFrom, null, function (eU, sU, ult) {
        if (eU || !ult || !ult.numero || (Date.now() - (ult.ts || 0)) > 4 * 60 * 1000) { cb(false); return; }
        adjuntar(ult.numero, 'Descarga', 'el contenedor');
      });
    });
    function adjuntar(numeroR, operacionR, etiqueta) {
      fb('GET', '/vl/contenedores', null, function (eC, sC, conts) {
        if (eC || !conts) { cb(false); return; }
        var contId = null;
        for (var id in conts) {
          var c = conts[id];
          if (c && c.fecha === fechaHoy && normalizarNumero(c.numero) === numeroR &&
              (c.operacion || 'Descarga') === operacionR) { contId = id; break; }
        }
        if (!contId) { cb(false); return; }
        guardarFotosDelMensaje(numeroR, descargadasMsg, function (ids, fallo, dups) {
          if (!ids.length && !dups) { cb(false); return; }
          fb('GET', '/vl/contenedores/' + contId, null, function (eG, sG, actual) {
            actual = actual || {};
            var fotos = actual.fotos || {};
            ids.forEach(function (fid) { fotos[fid] = true; });
            var total = Object.keys(fotos).length;
            var cambios = { fotos: fotos, numFotos: total };
            /* Si la foto traía la puerta en el caption, se anota */
            if (puertaTexto) cambios.puerta = puertaTexto;
            fb('PATCH', '/vl/contenedores/' + contId, cambios, function () {
              if (ids.length) {
                enviarRespuesta(from, '✅ Foto(s) agregada(s) a ' + etiqueta + ' ' + numeroR + ': ' + ids.length + '. Total en el sistema: ' + total + '.');
              } else {
                enviarRespuesta(from, '♻️ Esa foto ya estaba en ' + etiqueta + ' ' + numeroR + '. Total en el sistema: ' + total + '.');
              }
              cb(true);
            });
          });
        });
      });
    }
  }

  /* Guarda las fotos del mensaje bajo el contenedor, SALTANDO
     las que ya están guardadas (misma imagen = mismo hash):
     si el lumper reenvía la misma foto, no se duplica.
     cb(idsNuevos, fallo, duplicadas) */
  function guardarFotosDelMensaje(numero, descargadasMsg, cb) {
    var validas = descargadasMsg.filter(function (d) { return d; });
    if (descargadasMsg.length && !validas.length) { cb([], true, 0); return; }
    if (!validas.length) { cb([], false, 0); return; }
    fb('GET', '/fotosVL/' + numero, null, function (eF, sF, existentes) {
      var hashes = {};
      if (!eF && existentes) {
        for (var fid in existentes) {
          if (existentes[fid] && existentes[fid].hash) hashes[existentes[fid].hash] = true;
        }
      }
      var ids = [], fallo = false, dups = 0;
      var nuevas = [];
      validas.forEach(function (d) {
        if (d.hash && hashes[d.hash]) { dups++; return; }
        if (d.hash) hashes[d.hash] = true; /* ni dentro del mismo mensaje */
        nuevas.push(d);
      });
      if (!nuevas.length) { cb([], false, dups); return; }
      var quedan = nuevas.length;
      nuevas.forEach(function (d) {
        guardarRegistroFoto('/fotosVL/' + numero, { ts: Date.now(), from: from, data: d.dataUrl, hash: d.hash || '' }, function (id) {
          if (id) ids.push(id); else fallo = true;
          if (--quedan === 0) cb(ids, fallo, dups);
        });
      });
    });
  }

  function flujoPrincipal(numero, fotoIds, falloFoto, puerta, dups, opc) {
    var operacion = (opc && opc.operacion) || 'Descarga';
    var esCarga = operacion === 'Carga';
    var etiqueta = esCarga ? 'Carga' : 'Contenedor';
    var esRegistroNuevo = false;
    function avisarNuevoRegistro(lumperNombre) {
      if (!esRegistroNuevo) return;
      esRegistroNuevo = false;
      if (!from || from === AVISO_DUENO) return;
      var quien = (lumperNombre && lumperNombre !== 'WhatsApp') ? lumperNombre : String(from).replace('whatsapp:', '');
      var txt;
      if (esCarga) {
        txt = '🚛 Nueva carga reportada: ' + numero +
          (opc && opc.tipoCarga ? ' · ' + opc.tipoCarga : '') +
          (opc && opc.destino ? ' · Destino ' + opc.destino : '') +
          (puerta ? ' · Puerta ' + puerta : '') +
          ' · Reportó: ' + quien + ' · H&P Connect';
      } else {
        txt = '📦 Nuevo contenedor reportado: ' + numero +
          (puerta ? ' · Puerta ' + puerta : '') +
          ' · Reportó: ' + quien + ' · H&P Connect';
      }
      enviarRespuesta(AVISO_DUENO, txt);
    }
    /* 1) Mapa de teléfonos → nombre de lumper */
    fb('GET', '/vl/config/lumpers', null, function (errL, stL, lumpers) {
      var lumper = 'WhatsApp';
      if (!errL && lumpers && from && lumpers[from]) lumper = String(lumpers[from]);

      /* 2) Buscar si hoy ya existe un registro con este número */
      fb('GET', '/vl/contenedores', null, function (errC, stC, contenedores) {
        if (errC || stC !== 200) {
          enviarRespuesta(from, 'Hubo un problema guardando ' + (esCarga ? 'la carga ' : 'el contenedor ') + numero + '. Intenta de nuevo.');
          return;
        }
        contenedores = contenedores || {};
        var idExistente = null;
        for (var id in contenedores) {
          var c = contenedores[id];
          if (c && c.fecha === fechaHoy && normalizarNumero(c.numero) === numero &&
              (c.operacion || 'Descarga') === operacion) { idExistente = id; break; }
        }

        function seguirConRegistro(contId) {
          /* Recordar el último registro de este remitente (para
             juntarle después las fotos sin número: el candado del
             contenedor o la foto de la traila en la carga) */
          fb('PATCH', '/vl/ultimoRegistro/' + claveFrom, { numero: numero, ts: Date.now(), contId: contId, tipo: esCarga ? 'carga' : 'contenedor' }, function () {});
          if (esCarga) {
            fb('PATCH', '/vl/ultimaCarga/' + claveFrom, { numero: numero, ts: Date.now(), contId: contId }, function () {});
          } else {
            fb('PATCH', '/vl/ultimoContenedor/' + claveFrom, { numero: numero, ts: Date.now(), contId: contId }, function () {});
          }
          /* Si el mensaje traía la puerta (caption) y el registro
             no la tiene, se la ponemos */
          if (puerta && !(contenedores[contId] || {}).puerta) {
            fb('PATCH', '/vl/contenedores/' + contId, { puerta: puerta }, function () {});
          }
          /* En una carga, el estilo (Floor/Pallet/Mixta) que el
             OCR sacó de la lista se guarda en su campo propio
             para que la contadora sepa cuánto cobrar */
          if (opc && opc.tipoCarga && !(contenedores[contId] || {}).tipoCarga) {
            fb('PATCH', '/vl/contenedores/' + contId, { tipoCarga: opc.tipoCarga }, function () {});
          }
          if (!fotoIds.length) {
            var actual0 = contenedores[contId] || {};
            if (dups) {
              enviarRespuesta(from, '♻️ Esa(s) foto(s) ya estaba(n) en ' + (esCarga ? 'la carga ' : 'el contenedor ') + numero + '. Total en el sistema: ' + (actual0.numFotos || 0) + ' foto(s).');
            } else {
              var faltaPuerta0 = !(puerta || actual0.puerta);
              var msgSinFoto = '✅ ' + etiqueta + ' ' + numero + ' ' + (esCarga ? 'registrada' : 'registrado') + '. Total en el sistema: ' + (actual0.numFotos || 0) + ' foto(s).';
              if (faltaPuerta0 && !actual0.puertaPedida) {
                fb('PATCH', '/vl/contenedores/' + contId, { puertaPedida: true }, function () {});
                msgSinFoto += '\n🚪 Falta la PUERTA: respóndeme SOLO el número de la puerta donde quedó.';
              }
              enviarRespuesta(from, msgSinFoto);
              avisarNuevoRegistro(lumper);
            }
            return;
          }
          terminar(fotoIds, contId, falloFoto);
        }

        function terminar(fotoIds2, contId, fallo) {
          /* Sumar las fotos nuevas al registro del contenedor */
          fb('GET', '/vl/contenedores/' + contId, null, function (errG, stG, actual) {
            actual = actual || {};
            var fotos = actual.fotos || {};
            for (var i2 = 0; i2 < fotoIds2.length; i2++) fotos[fotoIds2[i2]] = true;
            var total = 0;
            for (var k in fotos) total++;
            fb('PATCH', '/vl/contenedores/' + contId, { fotos: fotos, numFotos: total }, function (errP) {
              if (errP || fallo) {
                enviarRespuesta(from, etiqueta + ' ' + numero + ': se guardó el registro, pero alguna foto falló. Total en el sistema: ' + total + '.');
              } else {
                var extra = '';
                if (esCarga && opc && opc.destino) extra = ' Destino: ' + opc.destino + '.';
                var faltaPuerta = !(puerta || actual.puerta);
                if (faltaPuerta && !actual.puertaPedida) {
                  fb('PATCH', '/vl/contenedores/' + contId, { puertaPedida: true }, function () {});
                  extra += '\n🚪 Falta la PUERTA: respóndeme SOLO el número de la puerta donde quedó.';
                }
                enviarRespuesta(from, (esCarga ? '🚛' : '✅') + ' ' + etiqueta + ' ' + numero + ' ' + (esCarga ? 'registrada' : 'registrado') + ': ' +
                  fotoIds2.length + ' foto(s). Total en el sistema: ' + total + '.' + extra);
                avisarNuevoRegistro(lumper);
              }
            });
          });
        }

        if (idExistente && esCarga) {
          /* Carga duplicada: la primera se queda en el calendario y
             este envío NO se suma al registro original: va a la
             sección «Duplicadas» de H&P Connect para revisión. */
          var dup = {
            numero: numero,
            fecha: fechaHoy,
            operacion: 'Carga',
            tipoCarga: (opc && opc.tipoCarga) || '',
            destino: (opc && opc.destino) || '',
            lumper: lumper,
            from: String(from || '').replace('whatsapp:', ''),
            ts: Date.now(),
            fotoIds: fotoIds,
            numFotos: fotoIds.length,
            fotosIdenticas: dups || 0
          };
          fb('POST', '/vl/duplicadas', dup, function (errDup) {
            if (errDup) {
              enviarRespuesta(from, 'La carga ' + numero + ' ya estaba registrada hoy y hubo un problema guardando el duplicado para revisión.');
              return;
            }
            enviarRespuesta(from, '♻️ La carga ' + numero + ' ya estaba registrada hoy. Tu envío quedó en la sección «Duplicadas» de H&P Connect para revisión; NO se contó dos veces.');
            if (from && from !== AVISO_DUENO) {
              enviarRespuesta(AVISO_DUENO, '♻️ Carga duplicada: ' + numero + (dup.tipoCarga ? ' · ' + dup.tipoCarga : '') + ' · La mandó: ' + (lumper && lumper !== 'WhatsApp' ? lumper : dup.from) + ' · Quedó en «Duplicadas» · H&P Connect');
            }
          });
        } else if (idExistente) {
          seguirConRegistro(idExistente);
        } else {
          /* Crear el registro con los mismos campos que usa control-hp.html */
          var nuevo = {
            numero: numero,
            carga: '',
            fecha: fechaHoy,
            puerta: puerta || '',
            operacion: operacion,
            tipoCarga: (opc && opc.tipoCarga) || '',
            lumper: lumper,
            chofer: '',
            destino: (opc && opc.destino) || '',
            sello: '',
            notas: (opc && opc.notas) || 'Reportado por WhatsApp',
            estado: 'Completado', /* H&P Connect: lo reportado por WhatsApp entra ya terminado (descargas y cargas) */
            creadoPor: 'WhatsApp',
            creadoCuando: selloLA(),
            fotos: {},
            numFotos: 0
          };
          fb('POST', '/vl/contenedores', nuevo, function (errN, stN, respN) {
            if (errN || !respN || !respN.name) {
              enviarRespuesta(from, 'Hubo un problema guardando ' + (esCarga ? 'la carga ' : 'el contenedor ') + numero + '. Intenta de nuevo.');
              return;
            }
            contenedores[respN.name] = nuevo;
            esRegistroNuevo = true;
            seguirConRegistro(respN.name);
          });
        }
      });
    });
  }
}


/* ---------- Resumen nocturno por WhatsApp (H&P Connect) ----------
   A las 9pm (hora de Los Ángeles) manda a Rodimiro el resumen del
   día. Solo corre donde hay credenciales de Twilio (el servicio
   del bot); la copia de sistema-hp no tiene y se queda callada. */
function revisarResumenNocturno() {
  if (!TWILIO_SID || !TWILIO_TOKEN) return;
  try {
    var ahoraLA = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Los_Angeles' }));
    if (ahoraLA.getHours() < 21) return;
    var hoy = selloLA().slice(0, 10);
    fb('GET', '/vl/resumenDiario/' + hoy, null, function (e, s, ya) {
      if (e || ya) return;
      fb('PATCH', '/vl/resumenDiario/' + hoy, { marcado: Date.now() }, function () {});
      fb('GET', '/vl/contenedores', null, function (e2, s2, conts) {
        if (e2 || !conts) return;
        fb('GET', '/vl/config/tarifaDescarga', null, function (e3, s3, tarifaCfg) {
          var tarifa = (typeof tarifaCfg === 'number' && tarifaCfg > 0) ? tarifaCfg : 200;
          fb('GET', '/vl/config/preciosCargas', null, function (e4, s4, pc) {
            pc = pc || {};
            fb('GET', '/vl/config/pagosLumpers', null, function (e5, s5, pl) {
              pl = pl || {};
              var nC = 0, nG = 0, dineroG = 0, lumpers = 0, est = { 'Floor': 0, 'Pallet': 0, 'Mixta': 0 };
              for (var id in conts) {
                var r = conts[id];
                if (!r || r.fecha !== hoy) continue;
                if (r.operacion === 'Carga') { nG++; dineroG += parseFloat(pc[r.tipoCarga]) || 0; lumpers += parseFloat(pl[r.tipoCarga]) || 0; if (r.tipoCarga && est.hasOwnProperty(r.tipoCarga)) est[r.tipoCarga]++; }
                else { nC++; lumpers += parseFloat(pl['Descarga']) || 0; }
              }
              var bruto = nC * tarifa + dineroG;
              var txt = '🌙 Resumen del día — H&P Connect\n' +
                '🚛 Contenedores: ' + nC + ' (por cobrar $' + (nC * tarifa).toLocaleString('en-US') + ')\n' +
                '📦 Cargas: ' + nG + ' · Floor ' + est['Floor'] + ' · Pallet ' + est['Pallet'] + ' · Mixta ' + est['Mixta'] + (dineroG > 0 ? ' (por cobrar $' + dineroG.toLocaleString('en-US') + ')' : '') + '\n' +
                '💰 Margen tras lumpers: $' + (bruto - lumpers).toLocaleString('en-US') + ' (bruto $' + bruto.toLocaleString('en-US') + ' − lumpers $' + lumpers.toLocaleString('en-US') + '; falta restar forklift drivers)\n' +
                'Detalle: https://sistema-hp.onrender.com/control';
              enviarRespuesta(AVISO_DUENO, txt);
            });
          });
        });
      });
    });
  } catch (e) { /* el resumen nunca debe tumbar el bot */ }
}
/* Resumen nocturno DESACTIVADO por orden de Rodimiro (2026-12-12): el número del bot se compartirá con todo el almacén. */

/* ---------- Servidor ---------- */

/* La app de la tablet «Registro de Horas» se sirve como página
   web en /horas (URL fija y corta, para favoritos de la tablet).
   El archivo horas.html vive en este mismo repo. */
var PAGINA_HORAS = null;
try {
  PAGINA_HORAS = fs.readFileSync(path.join(__dirname, 'horas.html'));
} catch (e) {
  console.log('No se pudo leer horas.html: ' + e.message);
}

/* El sistema «Control H&P» se sirve como página web en /control
   (URL fija y corta, para compartir con la contadora y la
   administración). El archivo control-hp.html vive en este repo. */
var PAGINA_CONTROL = null;
try {
  PAGINA_CONTROL = fs.readFileSync(path.join(__dirname, 'control-hp.html'));
} catch (e) {
  console.log('No se pudo leer control-hp.html: ' + e.message);
}

/* La página pública de contratación «Now Hiring» se sirve en
   /empleos y /logistics (réplica propia de hplogistics.llc/logistics,
   pedida por Rodimiro el 2026-12-13 para dejar de pagarla aparte).
   El archivo empleos.html vive en este mismo repo. */
var PAGINA_EMPLEOS = null;
try {
  PAGINA_EMPLEOS = fs.readFileSync(path.join(__dirname, 'empleos.html'));
} catch (e) { console.log('No se pudo leer empleos.html: ' + e.message); }
var PDF_TAREAS = null;
try {
  PDF_TAREAS = fs.readFileSync(path.join(__dirname, 'Reporte_Tareas_Configuradas.pdf'));
} catch (e) { PDF_TAREAS = null; }
  

/* La app «Registro de Cajas» se sirve en /cajas (pedida por Rodimiro
   el 2026-12-13): dar de alta el folio único de cada caja amarrado a
   su locación, para saber a dónde pertenece si se mueve o se extravía.
   El archivo cajas.html vive en este mismo repo y habla directo con
   Firebase (nodo /cajas), igual que la tablet de horas. */
var PAGINA_CAJAS = null;
try {
  PAGINA_CAJAS = fs.readFileSync(path.join(__dirname, 'cajas.html'));
} catch (e) {
  console.log('No se pudo leer cajas.html: ' + e.message);
}

/* El «Sistema de Almacén» se sirve en /almacen (pedido por Rodimiro el
   2026-12-13): simulación en línea tipo WeCharmer con el mapa de la nave
   y el inventario real, conectada EN VIVO al rastreo de folios de
   /cajas (Firebase /cajas), en español y chino, para mostrarle a China
   cómo debe trabajar el sistema con folios por caja. */
var PAGINA_ALMACEN = null;
try {
  PAGINA_ALMACEN = fs.readFileSync(path.join(__dirname, 'almacen.html'));
} catch (e) {
  console.log('No se pudo leer almacen.html: ' + e.message);
}

var servidor = http.createServer(function (req, res) {
  var ruta = new URL(req.url, 'http://localhost').pathname;

  if (req.method === 'GET' && ruta === '/') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bot de contenedores H&P activo');
    return;
  }

  if (req.method === 'GET' && (ruta === '/horas' || ruta === '/horas.html')) {
    if (PAGINA_HORAS) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(PAGINA_HORAS);
    } else {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Página de horas no disponible');
    }
    return;
  }

  if (req.method === 'GET' && (ruta === '/control' || ruta === '/control.html')) {
    if (PAGINA_CONTROL) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(PAGINA_CONTROL);
    } else {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Página del sistema no disponible');
    }
    return;
  }

  if (req.method === 'GET' && ruta === '/reporte-tareas.pdf') {
    if (PDF_TAREAS) {
      res.writeHead(200, { 'Content-Type': 'application/pdf' });
      res.end(PDF_TAREAS);
    } else {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('PDF no disponible');
    }
    return;
  }
  if (req.method === 'GET' && (ruta === '/empleos' || ruta === '/empleos.html' || ruta === '/logistics' || ruta === '/logistics.html')) {
    if (PAGINA_EMPLEOS) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(PAGINA_EMPLEOS);
    } else {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Página de empleos no disponible');
    }
    return;
  }

  if (req.method === 'GET' && (ruta === '/cajas' || ruta === '/cajas.html')) {
    if (PAGINA_CAJAS) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(PAGINA_CAJAS);
    } else {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Página de registro de cajas no disponible');
    }
    return;
  }

  if (req.method === 'GET' && (ruta === '/almacen' || ruta === '/almacen.html')) {
    if (PAGINA_ALMACEN) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(PAGINA_ALMACEN);
    } else {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Página del sistema de almacén no disponible');
    }
    return;
  }

  /* Solicitudes de empleo desde la página pública: se guardan en
     Firebase /solicitudes y se avisa a Rodimiro por WhatsApp. */
  if (ruta === '/solicitud' && (req.method === 'POST' || req.method === 'OPTIONS')) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
    var trozos = [];
    var bytes = 0;
    req.on('data', function (c) {
      bytes += c.length;
      if (bytes > 32 * 1024) { req.destroy(); return; }
      trozos.push(c);
    });
    req.on('end', function () {
      var d = null;
      try { d = JSON.parse(Buffer.concat(trozos).toString('utf8')); } catch (e) { d = null; }
      function limpio(v, max) { return String((v === null || v === undefined) ? '' : v).slice(0, max).trim(); }
      var nombre = d ? limpio(d.nombre, 120) : '';
      var email = d ? limpio(d.email, 160) : '';
      if (!d || !nombre || email.indexOf('@') < 1) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'faltan datos' }));
        return;
      }
      var registro = {
        nombre: nombre,
        telefono: limpio(d.telefono, 40),
        email: email,
        puesto: limpio(d.puesto, 40),
        experiencia: limpio(d.experiencia, 20),
        notas: limpio(d.notas, 1000),
        idioma: limpio(d.idioma, 5),
        cuando: limpio(d.cuando, 40),
        recibidoCuando: new Date().toISOString()
      };
      fb('POST', '/solicitudes', registro, function () {});
      var aviso = '📋 Nueva solicitud de empleo (página H&P)\n'
        + 'Nombre: ' + registro.nombre + '\n'
        + 'Puesto: ' + (registro.puesto || '—') + '\n'
        + 'Teléfono: ' + (registro.telefono || '—') + '\n'
        + 'Email: ' + registro.email
        + (registro.notas ? '\nNotas: ' + registro.notas : '');
      enviarRespuesta(AVISO_DUENO, aviso);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true }));
    });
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
      /* Responder de inmediato; el trabajo (OCR, Firebase) es asíncrono
         y la confirmación llega por la API de Twilio. */
      res.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-8' });
      res.end('<?xml version="1.0" encoding="UTF-8"?><Response></Response>');
      setImmediate(function () {
        try { procesarMensaje(form); }
        catch (e) { console.log('Error procesando mensaje: ' + e.message); }
      });
    });
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('No encontrado');
});

servidor.listen(PUERTO, function () {
  console.log('Bot de contenedores H&P escuchando en el puerto ' + PUERTO);
});
