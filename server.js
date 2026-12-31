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
var zlib = require('zlib');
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
var RESCATE = require('./rescate-fotos');
var extraerCargaTexto = require('./ocr-carga').extraerCargaTexto;
var PAGOS_ALFREDO = require('./pagos-alfredo');
var AVISOS_CB = require('./credibase-avisos').crear({
  peticion: peticion, twilioSid: TWILIO_SID, twilioToken: TWILIO_TOKEN, twilioFrom: TWILIO_FROM
});
AVISOS_CB.iniciar();

/* Avisos a los DUEÑOS de CREDIBASE (solicitudes, decisiones y
   pagos) por el número propio de CREDIBASE. enviarRespuesta-
   Credibase está declarada más abajo (function hoisted). */
var NOTIF_CB = require('./credibase-notificaciones').crear({
  peticion: peticion, enviarRespuestaCB: enviarRespuestaCredibase
});
NOTIF_CB.iniciar();

/* ---------- Envíos de CREDIBASE desde su número propio ----------
   CREDIBASE tendrá su propio número de Twilio (solo para
   créditos). El número vive en la base de CREDIBASE, en
   /config/bot, campo «numero» («whatsapp:+1XXXXXXXXXX»).
   Mientras ese campo no exista o esté vacío, los mensajes de
   CREDIBASE salen por enviarRespuesta, DESDE el número de H&P,
   exactamente como siempre. Cuando el número exista, salen
   desde él y ya no se copian al registro de H&P. */
function mandarWhatsDesde(desde, to, mensaje) {
  if (!TWILIO_SID || !TWILIO_TOKEN) {
    console.log('[sin credenciales Twilio] Respuesta CREDIBASE para ' + to + ': ' + mensaje);
    return;
  }
  var cuerpo = new URLSearchParams({ From: desde, To: to, Body: mensaje }).toString();
  peticion('https://api.twilio.com/2010-04-01/Accounts/' + TWILIO_SID + '/Messages.json', {
    metodo: 'POST',
    headers: {
      'Authorization': 'Basic ' + Buffer.from(TWILIO_SID + ':' + TWILIO_TOKEN).toString('base64'),
      'Content-Type': 'application/x-www-form-urlencoded',
      'Content-Length': Buffer.byteLength(cuerpo)
    },
    cuerpo: cuerpo
  }, function (err, status) {
    if (err || status >= 300) console.log('Error mandando mensaje CREDIBASE a ' + to + ': ' + (err ? err.message : 'HTTP ' + status));
  });
}
function enviarRespuestaCredibase(to, mensaje) {
  AVISOS_CB.numeroBot(function (numBot) {
    if (!numBot) { enviarRespuesta(to, mensaje); return; }
    mandarWhatsDesde(numBot, to, mensaje);
  });
}

/* Solicitud de crédito de CREDIBASE por WhatsApp (2026-12-19):
   si un número que NO es del equipo escribe «hola» o «crédito»,
   el bot le pide los datos paso a paso y la solicitud llega
   sola a CREDIBASE. El equipo (dueño, Mario y lumpers) nunca
   entra a este flujo. */
function ultimos10Tel(t) { var d = String(t || '').replace(/\D/g, ''); return d.length > 10 ? d.slice(-10) : d; }
function esEquipoCredibase(from, cb) {
  var d = ultimos10Tel(from);
  if (!d) { cb(false); return; }
  if (from === AVISO_DUENO || from === MARIO_WHATSAPP) { cb(true); return; }
  fb('GET', '/vl/config/lumpers', null, function (e, s, lump) {
    if (e || !lump) { cb(false); return; }
    cb(Object.keys(lump).some(function (k) { return ultimos10Tel(k) === d; }));
  });
}
var SOLICITUD_CB = require('./credibase-solicitud').crear({
  peticion: peticion, enviarRespuesta: enviarRespuesta, enviarRespuestaCB: enviarRespuestaCredibase,
  descargarFoto: descargarFoto,
  avisoDueno: AVISO_DUENO, esEquipo: esEquipoCredibase
});

/* Ruta exclusiva del número nuevo de CREDIBASE (POST
   /webhook-credibase): los mensajes de ese número SOLO pasan
   por los módulos de CREDIBASE (avisos y solicitud), jamás
   por los flujos de H&P. */
var RUTA_CB = require('./credibase-ruta').crear({ avisos: AVISOS_CB, solicitud: SOLICITUD_CB });
function procesarMensajeCredibase(form) {
  RUTA_CB.atender(form, function () {});
}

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
    var intro = 'WMS 定时任务配置报告 — HIGO[美西LA01仓] · 2026-12-14。附件为 PDF 报告 📎';
    var urlPdf = 'https://bot-whatsapp-hp.onrender.com/reporte-tareas.pdf';
    enviarTwilioConEstado(MARIO_WHATSAPP, intro, function (errI, stI) {
      if (errI || stI >= 300) { confirmarMario('despacho falló: ' + (errI ? String(errI.message || errI) : ('HTTP ' + stI)), 0); return; }
      enviarTwilioConEstado(MARIO_WHATSAPP, '📄 WMS 定时任务配置完成报告（见附件）', function (errP, stP) {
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

/* ---------- Aviso para Mario (comando del dueño) ----------
   Rodimiro escribe «AVISO MARIO» al bot y el bot le manda a Mario
   el aviso guardado en /avisoMario (campo texto); si no hay texto
   guardado o falla la lectura, usa el texto por defecto de abajo.
   Mismo estilo de confirmación que el REPORTE MARIO: distingue
   «despachado (Twilio aceptó)» y avisa si Mario nunca escribió al
   bot (revisando /vl/config/lumpers). */
function enviarAvisoMario() {
  var TEXTO_DEFECTO = '你好 Mario，通知一下：我们的 WhatsApp 机器人已经设置完成，现在可以自动处理空箱上报。仓库人员将空箱照片发给机器人并注明“VACÍO”，机器人会读取集装箱号，照片会自动上传到 WeCharmer，并发送报空通知（卸空通知）。特此告知。— H&P Logistics';
  fb('GET', '/avisoMario', null, function (e, s, rep) {
    var texto = (rep && rep.texto) ? rep.texto : TEXTO_DEFECTO;
    var partes = partirTexto(texto, 1400);
    var i = 0, fallo = '';
    (function sig() {
      if (i >= partes.length) { confirmarAviso(fallo, partes.length); return; }
      enviarTwilioConEstado(MARIO_WHATSAPP, partes[i], function (err, status) {
        if ((err || status >= 300) && !fallo) fallo = err ? String(err.message || err) : ('HTTP ' + status);
        i++; sig();
      });
    })();
    function confirmarAviso(fallo, numPartes) {
      fb('PATCH', '/avisoMario', { enviado: Date.now(), partes: numPartes, error: fallo }, function () {});
      if (fallo) { enviarRespuesta(AVISO_DUENO, '❌ No se pudo despachar el aviso a Mario (' + fallo + ').'); return; }
      fb('GET', '/vl/config/lumpers', null, function (eL, sL, lump) {
        var yaEscribio = !!(lump && lump[MARIO_WHATSAPP]);
        var msg = numPartes > 1 ? ('✅ Aviso despachado a Mario en ' + numPartes + ' mensajes (Twilio aceptó el envío).') : '✅ Aviso despachado a Mario (Twilio aceptó el envío).';
        if (!yaEscribio) msg += ' ⚠️ OJO: Mario nunca le ha escrito al bot y WhatsApp puede NO entregar mensajes así. Si no le llega, dile que le mande un «hola» al bot y vuelve a mandar AVISO MARIO.';
        enviarRespuesta(AVISO_DUENO, msg);
      });
    }
  });
}

/* ---------- Aviso al equipo de descarga (comando del dueño) ----------
   Rodimiro escribe «AVISO EQUIPO» al bot y el bot manda a TODOS los
   que envían fotos de contenedores el aviso guardado en /avisoEquipo
   (raíz, campo texto). Destinatarios: los registrados en
   /vl/config/lumpers MÁS los números que aparecen como remitentes en
   /vl/duplicadas. Se excluye siempre al dueño y a Mario. Al terminar,
   el bot confirma al dueño por persona: aceptado por Twilio o el
   error (p. ej. ventana de 24h cerrada) y guarda el detalle en
   /avisoEquipo (enviado, resultados). */
function enviarAvisoEquipo() {
  fb('GET', '/avisoEquipo', null, function (e, s, rep) {
    if (!rep || !rep.texto) { enviarRespuesta(AVISO_DUENO, '⚠️ No hay aviso cargado para el equipo.'); return; }
    fb('GET', '/vl/config/lumpers', null, function (eL, sL, lumpers) {
      fb('GET', '/vl/duplicadas', null, function (eD, sD, dups) {
        var dest = {}, nombres = {};
        lumpers = lumpers || {};
        Object.keys(lumpers).forEach(function (k) { dest[k] = true; nombres[k] = String(lumpers[k]); });
        dups = dups || {};
        Object.keys(dups).forEach(function (k) {
          var f = dups[k] && dups[k].from ? String(dups[k].from) : '';
          if (/^\+\d{7,}$/.test(f)) { var w = 'whatsapp:' + f; dest[w] = true; if (!nombres[w]) nombres[w] = ''; }
        });
        delete dest[AVISO_DUENO];
        delete dest[MARIO_WHATSAPP];
        var lista = Object.keys(dest);
        if (!lista.length) { enviarRespuesta(AVISO_DUENO, '⚠️ No encontré destinatarios del equipo.'); return; }
        var partes = partirTexto(rep.texto, 1400);
        var resultados = {}, fallos = 0, i = 0;
        (function sigNum() {
          if (i >= lista.length) { confirmarEquipo(); return; }
          var to = lista[i]; i++;
          var j = 0, falloNum = '';
          (function sigParte() {
            if (j >= partes.length) {
              resultados[to] = falloNum ? ('error: ' + falloNum) : 'aceptado';
              if (falloNum) fallos++;
              sigNum(); return;
            }
            enviarTwilioConEstado(to, partes[j], function (err, status) {
              if ((err || status >= 300) && !falloNum) falloNum = err ? String(err.message || err) : ('HTTP ' + status);
              j++; sigParte();
            });
          })();
        })();
        function confirmarEquipo() {
          fb('PATCH', '/avisoEquipo', { enviado: Date.now(), resultados: resultados }, function () {});
          var lineas = lista.map(function (to) {
            var nom = nombres[to] ? (nombres[to] + ' ') : '';
            return (resultados[to] === 'aceptado' ? '✅ ' : '❌ ') + nom + '(' + to.replace('whatsapp:', '') + ')' + (resultados[to] === 'aceptado' ? '' : ' — ' + resultados[to]);
          });
          var msg = (fallos === 0)
            ? ('✅ Aviso despachado al equipo: Twilio aceptó el envío a los ' + lista.length + '.\n' + lineas.join('\n') + '\nOJO: «aceptado» no es «entregado»; si alguien lleva más de 24h sin escribirle al bot, WhatsApp puede no entregarlo hasta que le escriba de nuevo.')
            : ('⚠️ Aviso despachado con ' + fallos + ' fallo(s) de ' + lista.length + ':\n' + lineas.join('\n'));
          enviarRespuesta(AVISO_DUENO, msg);
        }
      });
    });
  });
}

/* ---------- Pagos de Alfredo (apartado del bot) ----------
   Pedido por Rodimiro el 2026-12-19: ALFREDO manda el registro
   de su pago al bot (la foto del comprobante de Mercado Pago
   y/o el monto en texto) y el bot lo anota en sus préstamos
   (/vl/prestamos, los mismos de H&P Connect → Préstamos) y le
   avisa a Rodimiro al momento. La lógica de montos y préstamos
   vive en pagos-alfredo.js (probada en probar-pagos-alfredo.js).
   - Remitente Alfredo: el número amarrado en /vl/config/alfredo
     (campo numero, formato whatsapp:+1...) o el número ya
     registrado en /vl/config/lumpers con nombre «Alfredo…».
     Un número SIN registrar solo se desvía a este flujo si su
     mensaje anuncia un pago (trae «pago» y un monto); cada
     registro le avisa al dueño con el número remitente para
     que él lo verifique.
   - Los comprobantes (fotos) viven en /fotosPagos/<clavePrestamo>
     (raíz, FUERA de /vl, como las demás fotos del bot).
   - Este flujo SOLO escribe en /vl/prestamos, /fotosPagos,
     /fotosPagosPendientes y /pagosAlfredoEstado: jamás toca
     contenedores ni Finanzas. */

function leerPrestamosAlfredo(cb) {
  fb('GET', '/vl/prestamos', null, function (e, s, datos) {
    cb(e ? [] : PAGOS_ALFREDO.listaPrestamos(datos));
  });
}

/* ¿Este mensaje va al apartado de pagos de Alfredo? */
function esRemitenteAlfredo(form, cb) {
  var from = form.From || '';
  var body = form.Body || '';
  if (!from || from === AVISO_DUENO) { cb(false); return; }
  fb('GET', '/vl/config/alfredo', null, function (e, s, cfg) {
    if (!e && cfg && cfg.numero && from === cfg.numero) { cb(true); return; }
    fb('GET', '/vl/config/lumpers', null, function (eL, sL, lump) {
      var nombre = (!eL && lump && lump[from]) ? String(lump[from]) : '';
      if (/^\s*alfredo\b/i.test(nombre)) { cb(true); return; }
      /* Sin nombre registrado: solo si el mensaje anuncia un pago */
      cb(!nombre && PAGOS_ALFREDO.esTextoPago(body));
    });
  });
}

/* Registra las acciones ya decididas por pagos-alfredo.js.
   fotosData = data URL de comprobantes (van al primer pago).
   Al terminar vuelve a leer los préstamos y pasa la lista
   actualizada a alTerminar(listaNueva). */
function registrarPagosAlfredo(lista, acciones, fotosData, registradoPor, alTerminar) {
  var hoy = hoyLA();
  var fotos = (fotosData || []).filter(function (d) { return !!d; });
  var i = 0;
  (function sigAccion() {
    if (i >= acciones.length) {
      leerPrestamosAlfredo(function (listaNueva) { alTerminar(listaNueva); });
      return;
    }
    var ac = acciones[i]; i++;
    var esPrimera = (i === 1);
    function guardarPago(claveFoto) {
      fb('POST', '/vl/prestamos/' + ac.key + '/pagos', {
        fecha: hoy, monto: ac.monto, registradoPor: registradoPor,
        ts: Date.now(), comprobante: claveFoto || ''
      }, function () { sigAccion(); });
    }
    if (esPrimera && fotos.length) {
      var quedan = fotos.length, claves = [];
      fotos.forEach(function (data) {
        fb('POST', '/fotosPagos/' + ac.key, { data: data, ts: Date.now(), from: registradoPor, monto: ac.monto }, function (eF, sF, rF) {
          if (!eF && rF && rF.name) claves.push(rF.name);
          if (--quedan === 0) guardarPago(claves.join(','));
        });
      });
    } else guardarPago('');
  })();
}

function lineasDeAcciones(acciones, listaNueva) {
  var porNum = {};
  listaNueva.forEach(function (p) { porNum[p.num] = p; });
  return acciones.map(function (ac) {
    var p = porNum[ac.num];
    return '• ' + PAGOS_ALFREDO.fmt(ac.monto) + ' → ' + (p ? PAGOS_ALFREDO.lineaEstado(p, hoyLA()) : ('préstamo ' + ac.num));
  });
}

/* El flujo de Alfredo: foto del comprobante y/o monto en texto. */
function flujoPagosAlfredo(form) {
  var from = form.From || '';
  var body = form.Body || '';
  var numMedia = parseInt(form.NumMedia || '0', 10) || 0;
  var urls = [];
  for (var i = 0; i < numMedia; i++) {
    if (form['MediaUrl' + i]) urls.push({ url: form['MediaUrl' + i], tipo: form['MediaContentType' + i] || '' });
  }
  var claveFrom = claveRemitente(from);
  var RUTA_EST = '/pagosAlfredoEstado/' + claveFrom;
  var RUTA_FOTOS_PEND = '/fotosPagosPendientes/' + claveFrom;
  var telefono = String(from || '').replace('whatsapp:', '');

  try {
    leerPrestamosAlfredo(function (lista) {
      if (!lista.length) {
        enviarRespuesta(from, 'Por el momento no tengo préstamos registrados para anotar el pago. Avísale a Rodimiro, por favor.');
        enviarRespuesta(AVISO_DUENO, '⚠️ Un mensaje de pago llegó al apartado de Alfredo (desde ' + telefono + '), pero /vl/prestamos no devolvió préstamos de Alfredo.');
        return;
      }
      if (urls.length) {
        var descargadas = new Array(urls.length), q = urls.length;
        urls.forEach(function (f, idx) {
          descargarFoto(f.url, f.tipo, function (d) {
            descargadas[idx] = d ? d.dataUrl : null;
            if (--q === 0) conFotos(descargadas.filter(function (d) { return !!d; }));
          });
        });
      } else conTexto();

      function conFotos(fotosData) {
        var monto = PAGOS_ALFREDO.extraerMonto(body);
        if (monto !== null) { decidirYRegistrar(monto, PAGOS_ALFREDO.extraerNumPrestamo(body, lista.length), fotosData); return; }
        /* Foto sin monto: se estaciona el comprobante y se pide el monto */
        if (!fotosData.length) { enviarRespuesta(from, 'No pude descargar tu foto. Intenta de nuevo, por favor.'); return; }
        var quedan = fotosData.length;
        fotosData.forEach(function (data) {
          fb('POST', RUTA_FOTOS_PEND, { data: data, ts: Date.now(), from: from }, function () {
            if (--quedan === 0) {
              fb('PATCH', RUTA_EST, { esperandoMonto: true, ts: Date.now() }, function () {});
              enviarRespuesta(from, '📸 Recibí tu comprobante. ¿De cuánto fue el pago? Escríbeme el monto, ejemplo: 5000');
            }
          });
        });
      }

      function conTexto() {
        fb('GET', RUTA_EST, null, function (eE, sE, est) {
          est = est || {};
          var monto = PAGOS_ALFREDO.extraerMonto(body);
          var numSolo = PAGOS_ALFREDO.extraerNumPrestamo(body, lista.length);
          /* Respuesta al «¿para cuál préstamo?» (solo el número) */
          if (est.esperandoPrestamo && est.monto && numSolo && monto === null) {
            tomarFotosPendientes(function (fotosData) { decidirYRegistrar(est.monto, numSolo, fotosData); });
            return;
          }
          if (monto !== null) {
            tomarFotosPendientes(function (fotosData) { decidirYRegistrar(monto, numSolo, fotosData); });
            return;
          }
          if (PAGOS_ALFREDO.esTextoPago(body) || est.esperandoMonto) {
            enviarRespuesta(from, '¿De cuánto fue el pago? Escríbeme el monto, ejemplo: PAGO 5000 (y la foto del comprobante).');
            return;
          }
          enviarRespuesta(from, 'Hola 👋 Para registrar tu pago mándame la foto del comprobante y el monto, ejemplo: PAGO 5000. Yo lo anoto y le aviso a Rodimiro.');
        });
      }

      function tomarFotosPendientes(cb) {
        fb('GET', RUTA_FOTOS_PEND, null, function (eF, sF, pend) {
          var fotosData = [];
          if (!eF && pend) Object.keys(pend).forEach(function (k) { if (pend[k] && pend[k].data) fotosData.push(pend[k].data); });
          if (fotosData.length) fb('DELETE', RUTA_FOTOS_PEND, null, function () {});
          cb(fotosData);
        });
      }

      function decidirYRegistrar(monto, numExplicito, fotosData) {
        var dec = PAGOS_ALFREDO.decidir(lista, monto, numExplicito);
        if (dec.error) { enviarRespuesta(from, '⚠️ No pude registrar el pago: ' + dec.error + '. Avísale a Rodimiro, por favor.'); return; }
        if (dec.preguntar) {
          /* La foto (si traía) queda estacionada hasta que confirme el préstamo */
          if (fotosData && fotosData.length) {
            fotosData.forEach(function (data) { fb('POST', RUTA_FOTOS_PEND, { data: data, ts: Date.now(), from: from }, function () {}); });
          }
          fb('PATCH', RUTA_EST, { esperandoPrestamo: true, monto: monto, ts: Date.now() }, function () {});
          var lineas = lista.filter(function (p) { return !p.completo; }).map(function (p) {
            return p.num + ' · ' + PAGOS_ALFREDO.describir(p);
          });
          enviarRespuesta(from, '¿Para cuál préstamo es el pago de ' + PAGOS_ALFREDO.fmt(monto) + '?\n' + lineas.join('\n') + '\nRespóndeme con el número (1, 2 o 3).');
          return;
        }
        fb('DELETE', RUTA_EST, null, function () {});
        registrarPagosAlfredo(lista, dec.acciones, fotosData, telefono, function (listaNueva) {
          var lineas = lineasDeAcciones(dec.acciones, listaNueva);
          enviarRespuesta(from, '✅ Pago registrado:\n' + lineas.join('\n') + '\n¡Gracias!');
          fb('GET', '/vl/config/lumpers', null, function (eL, sL, lump) {
            var registrado = !!(!eL && lump && lump[from]);
            var aviso = '💰 Alfredo registró un pago por el bot:\n' + lineas.join('\n') + '\nLo mandó desde ' + telefono + '.';
            if (!registrado) aviso += ' ⚠️ Ese número aún no tiene nombre registrado en el bot; confirma que sea Alfredo.';
            enviarRespuesta(AVISO_DUENO, aviso);
          });
        });
      }
    });
  } catch (e) {
    console.log('Error en flujo de pagos de Alfredo: ' + e.message);
  }
}

/* Estado de los préstamos de Alfredo (comando del dueño: «ALFREDO») */
function enviarEstadoAlfredo() {
  leerPrestamosAlfredo(function (lista) {
    if (!lista.length) { enviarRespuesta(AVISO_DUENO, '⚠️ No encontré préstamos de Alfredo en el sistema.'); return; }
    var hoy = hoyLA();
    var lineas = lista.map(function (p) { return '• ' + PAGOS_ALFREDO.lineaEstado(p, hoy); });
    var totalPrestado = 0, totalPagado = 0;
    lista.forEach(function (p) { totalPrestado += p.monto; totalPagado += p.totalPagado; });
    enviarRespuesta(AVISO_DUENO, '📋 Préstamos de Alfredo (prestado ' + PAGOS_ALFREDO.fmt(totalPrestado) + ' · pagado ' + PAGOS_ALFREDO.fmt(totalPagado) + '):\n' + lineas.join('\n'));
  });
}

/* Registro manual del dueño: «PAGO ALFREDO 5000» o «PAGO ALFREDO 2 6000» */
function comandoPagoAlfredoDueno(texto) {
  leerPrestamosAlfredo(function (lista) {
    if (!lista.length) { enviarRespuesta(AVISO_DUENO, '⚠️ No encontré préstamos de Alfredo en el sistema.'); return; }
    var resto = String(texto || '').replace(/^\s*pago\s+alfredo\s*/i, '');
    var monto = PAGOS_ALFREDO.extraerMonto(resto);
    var numExp = PAGOS_ALFREDO.extraerNumPrestamo(resto, lista.length);
    if (monto === null) { enviarRespuesta(AVISO_DUENO, '⚠️ No entendí el monto. Escríbelo así: PAGO ALFREDO 5000 (o PAGO ALFREDO 2 6000 indicando el préstamo).'); return; }
    var dec = PAGOS_ALFREDO.decidir(lista, monto, numExp);
    if (dec.error) { enviarRespuesta(AVISO_DUENO, '⚠️ No registré el pago: ' + dec.error + '.'); return; }
    if (dec.preguntar) {
      var lineas = lista.filter(function (p) { return !p.completo; }).map(function (p) { return p.num + ' · ' + PAGOS_ALFREDO.describir(p); });
      enviarRespuesta(AVISO_DUENO, '⚠️ El pago de ' + PAGOS_ALFREDO.fmt(monto) + ' no cae solo en un préstamo. Indica cuál: PAGO ALFREDO <nº> ' + monto + '\n' + lineas.join('\n'));
      return;
    }
    registrarPagosAlfredo(lista, dec.acciones, [], 'Rodimiro (dueño)', function (listaNueva) {
      enviarRespuesta(AVISO_DUENO, '✅ Pago de Alfredo registrado por ti:\n' + lineasDeAcciones(dec.acciones, listaNueva).join('\n'));
    });
  });
}

/* ---------- Reporte de contenedor VACÍO para WeCharmer ----------
   Pedido por Rodimiro el 2026-12-14: el mismo bot recibe las fotos
   del contenedor ya vacío, lee el número DESDE LA FOTO (el mismo
   OCR con validación del dígito verificador ISO 6346) y lo deja
   en cola para subirlo a WeCharmer y reportar el vacío.
   TODO queda FUERA de H&P, por regla expresa de Rodimiro:
   - El registro vive en /vaciosWeCharmer (raíz, NO bajo /vl).
   - Las fotos viven en /fotosVacios/<idDelRegistro> (NO en /fotosVL).
   - Este flujo NUNCA escribe en /vl/contenedores.
   Detección: si el texto del mensaje o el caption de una foto trae
   «vacío»/«vacio» o «finish» (así reporta el equipo de WeCharmer:
   la foto del número con el caption «Finish»), el remitente entra
   en «modo vacío» por 30 min
   (ventana de tanda por remitente, como la de la puerta en el
   flujo principal) y TODAS las fotos de esa tanda van SOLO a este
   flujo. Las fotos sin número legible se estacionan en
   /fotosVaciosPendientes/<remitente> hasta 12 horas (la misma
   ventana de /fotosPendientes) y se juntan cuando el número se
   conoce; las fotos sin número que llegan justo después de un
   registro se juntan a ese registro (ventana de 4 min, como el
   candado en el flujo principal). Al activarse este flujo también
   se rescatan las fotos recientes (30 min) que el flujo normal
   haya apartado en /fotosPendientes/<remitente> (p. ej. la foto
   llegó antes que la palabra «vacío»/«finish»): se copian a
   /fotosVaciosPendientes y se borran del apartado normal, para
   que NO queden esperando un registro de H&P. */
var VENTANA_MODO_VACIO = 30 * 60 * 1000;
var VENTANA_FOTOS_VACIO = 12 * 60 * 60 * 1000;
var VENTANA_ADJUNTAR_VACIO = 4 * 60 * 1000;

/* ¿El texto anuncia un contenedor vacío? (sin acentos ni
   mayúsculas). El equipo de WeCharmer suele reportar el vacío
   con el caption «Finish» (terminaron de descargar = el
   contenedor ya quedó vacío), así que «finish» dispara este
   mismo flujo, con la misma ventana y comportamiento. */
function esTextoVacio(texto) {
  var t = String(texto || '').toLowerCase();
  try { t = t.normalize('NFD').replace(/[\u0300-\u036f]/g, ''); } catch (e) { t = t.replace(/\u00ed/g, 'i').replace(/\u00e1/g, 'a'); }
  return /\bvacio\b/.test(t) || /\bfinish\b/.test(t);
}

/* Punto de entrada de los mensajes: primero se revisa si el
   mensaje es de un contenedor VACÍO (va a su propio flujo, jamás
   al de H&P); si no, sigue el proceso normal de siempre. */
function procesarMensaje(form) {
  var from = form.From || '';
  var body = form.Body || '';
  if (!from) { procesarMensajeNormal(form); return; }
  /* Primero: el apartado de pagos de Alfredo (su propio flujo;
     jamás pasa por contenedores ni por vacíos). */
  esRemitenteAlfredo(form, function (esAlf) {
    if (esAlf) { flujoPagosAlfredo(form); return; }
    /* Después: clientes de CREDIBASE (base aparte). Si el número es
       de un cliente o aplicante, se le atiende su aviso/estado y el
       mensaje no entra a los flujos de H&P. */
    try {
      AVISOS_CB.atenderCliente(form, function (esCliente) {
        if (esCliente) return;
        /* Después: la solicitud de crédito de CREDIBASE por
           WhatsApp («hola»/«crédito» de un número ajeno). */
        try {
          SOLICITUD_CB.atender(form, function (manejado) {
            if (manejado) return;
            seguirFlujoNormal();
          });
        } catch (e) {
          console.log('Error en solicitud CREDIBASE: ' + e.message);
          seguirFlujoNormal();
        }
      });
    } catch (e) {
      console.log('Error en avisos CREDIBASE: ' + e.message);
      seguirFlujoNormal();
    }
  });
  function seguirFlujoNormal() {
    try {
      if (esTextoVacio(body)) { flujoVacio(form); return; }
      /* Sin la palabra «vacío»: solo se desvía si el remitente está
         en plena tanda de vacío (modo activo hace poco) y el mensaje
         trae fotos o un número de contenedor; un texto suelto («ok»,
         la puerta, etc.) sigue su camino normal. */
      var numMedia0 = parseInt(form.NumMedia || '0', 10) || 0;
      if (!numMedia0 && !extraerContenedor(body)) { procesarMensajeNormal(form); return; }
      fb('GET', '/vaciosWeCharmerEstado/' + claveRemitente(from), null, function (eE, sE, est) {
        if (!eE && est && est.activo && (Date.now() - (est.desde || 0)) < VENTANA_MODO_VACIO) { flujoVacio(form); return; }
        procesarMensajeNormal(form);
      });
    } catch (e) {
      console.log('Error revisando modo vacío: ' + e.message);
      procesarMensajeNormal(form);
    }
  }
}

/* El flujo del vacío en sí. Todo con callbacks y errores
   atrapados: un fallo aquí NUNCA tumba el flujo principal. */
function flujoVacio(form) {
  var from = form.From || '';
  var body = form.Body || '';
  var numMedia = parseInt(form.NumMedia || '0', 10) || 0;
  var urls = [];
  for (var i = 0; i < numMedia; i++) {
    if (form['MediaUrl' + i]) urls.push({ url: form['MediaUrl' + i], tipo: form['MediaContentType' + i] || '' });
  }
  var claveFrom = claveRemitente(from);
  var RUTA_EST = '/vaciosWeCharmerEstado/' + claveFrom;
  var RUTA_PEND = '/fotosVaciosPendientes/' + claveFrom;
  var numeroTexto = extraerContenedor(body);
  var telefono = String(from || '').replace('whatsapp:', '');
  var nombreRem = telefono;

  try {
    /* El remitente queda en modo vacío: se renueva la ventana */
    fb('PATCH', RUTA_EST, { activo: true, desde: Date.now() }, function () {});
    /* Nombre del remitente (SOLO lectura del mapa de lumpers) */
    fb('GET', '/vl/config/lumpers', null, function (eL, sL, lumpers) {
      if (!eL && lumpers && lumpers[from]) nombreRem = String(lumpers[from]);
      /* Antes de seguir: rescatar las fotos recientes que el
         flujo normal haya apartado de este remitente, para que
         se junten a ESTE vacío y no a un registro de H&P. */
      rescatarDePendientesNormal(function () { seguir(); });
    });
  } catch (e) {
    console.log('Error en flujo de vacío: ' + e.message);
  }

  function seguir() {
    if (!urls.length) {
      /* Solo texto: si trae el número, se registra con las fotos
         estacionadas; si no, queda el modo activo y se le pide
         que mande las fotos. */
      if (numeroTexto) { completarVacio(numeroTexto, []); return; }
      enviarRespuesta(from, '👍 Anotado: modo VACÍO activado. Mándame las fotos del contenedor vacío (que se vea el número en la puerta) y lo dejo en cola para reportarlo en WeCharmer.');
      return;
    }
    /* Descargar todas las fotos del mensaje */
    var descargadas = new Array(urls.length);
    var qDesc = urls.length;
    urls.forEach(function (f, idx) {
      descargarFoto(f.url, f.tipo, function (d) {
        descargadas[idx] = d;
        if (--qDesc === 0) trasDescarga(descargadas);
      });
    });
  }

  function trasDescarga(descargadas) {
    if (numeroTexto) { completarVacio(numeroTexto, descargadas); return; }
    /* Sin número en el texto: leerlo de las fotos, una por una
       (el mismo lector del flujo principal) */
    var idx = 0;
    function siguiente() {
      if (idx >= descargadas.length) { sinNumero(descargadas); return; }
      var d = descargadas[idx++];
      if (!d) { siguiente(); return; }
      leerNumeroDeFoto(d.buffer, function (resFoto) {
        if (resFoto && resFoto.numero) completarVacio(resFoto.numero, descargadas);
        else siguiente();
      });
    }
    siguiente();
  }

  /* Ninguna foto trajo número válido: NO se crea registro. */
  function sinNumero(descargadas) {
    /* ¿Acaba de registrar un vacío? Las fotos sin número (el
       interior vacío, las cajas) se juntan a ESE registro, como
       el candado en el flujo principal. */
    fb('GET', RUTA_EST, null, function (eE, sE, est) {
      est = est || {};
      if (est.ultimoRegistro && est.ultimoNumero && (Date.now() - (est.ultimoTs || 0)) < VENTANA_ADJUNTAR_VACIO) {
        adjuntarAVacio(est.ultimoRegistro, est.ultimoNumero, descargadas);
        return;
      }
      estacionarLista(listaDeDescargadas(descargadas), function (n) {
        if (n > 0) {
          enviarRespuesta(from, '📸 Recibí tu(s) foto(s) del contenedor vacío, pero no pude leer el número. Mándame una foto más clara del número en la puerta (o el número en un mensaje de texto) y junto tus fotos. Sin el número, el vacío NO se registra.');
        } else {
          enviarRespuesta(from, 'No pude descargar tu(s) foto(s). Intenta de nuevo.');
        }
      });
    });
  }

  function listaDeDescargadas(descargadas) {
    var lista = [];
    (descargadas || []).forEach(function (d) {
      if (d) lista.push({ data: d.dataUrl, hash: d.hash || '', ts: Date.now(), from: from });
    });
    return lista;
  }

  /* Estaciona fotos {data, hash, ts, from} en la ruta de
     pendientes del remitente; cb(cuantas) */
  function estacionarLista(lista, cb) {
    if (!lista.length) { cb(0); return; }
    var quedan = lista.length, guardadas = 0;
    lista.forEach(function (f) {
      fb('POST', RUTA_PEND, { ts: f.ts || Date.now(), from: f.from || from, data: f.data, hash: f.hash || '' }, function (errF, stF, respF) {
        if (!errF && respF && respF.name) guardadas++;
        if (--quedan === 0) cb(guardadas);
      });
    });
  }

  /* Rescate desde el flujo NORMAL: si este remitente tiene fotos
     recientes apartadas en /fotosPendientes (llegaron ANTES de la
     palabra «vacío»/«finish», o con un caption que el flujo normal
     no supo clasificar), se copian a /fotosVaciosPendientes con
     el mismo formato {ts, from, data, hash} y se borran del
     apartado normal SOLO si la copia salió completa. Ventana:
     30 min (la misma del modo vacío) — son fotos de ESTA tanda;
     las más viejas se quedan en el flujo normal, intactas.
     cb() siempre, haya o no rescate: un fallo aquí no detiene
     el flujo del vacío. */
  function rescatarDePendientesNormal(cb) {
    var RUTA_PEND_NORMAL = '/fotosPendientes/' + claveFrom;
    try {
      fb('GET', RUTA_PEND_NORMAL, null, function (eN, sN, pendN) {
        if (eN || !pendN) { cb(); return; }
        var recientes = [];
        for (var pid in pendN) {
          var pf = pendN[pid];
          if (pf && pf.data && (Date.now() - (pf.ts || 0)) < VENTANA_MODO_VACIO) {
            recientes.push({ pid: pid, foto: { data: pf.data, hash: pf.hash || '', ts: pf.ts || Date.now(), from: pf.from || from } });
          }
        }
        if (!recientes.length) { cb(); return; }
        estacionarLista(recientes.map(function (r) { return r.foto; }), function (n) {
          if (n >= recientes.length) {
            recientes.forEach(function (r) {
              fb('DELETE', RUTA_PEND_NORMAL + '/' + r.pid, null, function () {});
            });
            console.log('Vacío: rescatada(s) ' + n + ' foto(s) del apartado normal de ' + from + ' a /fotosVaciosPendientes');
          } else {
            console.log('Vacío: copia parcial del apartado normal de ' + from + ' (' + n + '/' + recientes.length + '); no se borra nada del apartado normal');
          }
          cb();
        });
      });
    } catch (e) {
      console.log('Error rescatando pendientes del flujo normal: ' + e.message);
      cb();
    }
  }

  /* Junta fotos sin número al vacío que este remitente acaba de
     registrar (mismo formato y dedupe por hash que /fotosVL) */
  function adjuntarAVacio(registroId, numero, descargadas) {
    var validas = (descargadas || []).filter(function (d) { return d; });
    if (!validas.length) { enviarRespuesta(from, 'No pude descargar tu(s) foto(s). Intenta de nuevo.'); return; }
    fb('GET', '/fotosVacios/' + registroId, null, function (eF, sF, existentes) {
      var hashes = {};
      if (!eF && existentes) {
        for (var fid in existentes) {
          if (existentes[fid] && existentes[fid].hash) hashes[existentes[fid].hash] = true;
        }
      }
      var nuevas = [];
      validas.forEach(function (d) {
        if (d.hash && hashes[d.hash]) return;
        if (d.hash) hashes[d.hash] = true;
        nuevas.push(d);
      });
      if (!nuevas.length) {
        enviarRespuesta(from, '♻️ Esa(s) foto(s) ya estaba(n) en el vacío del contenedor ' + numero + '.');
        return;
      }
      var quedan = nuevas.length, agregadas = 0;
      nuevas.forEach(function (d) {
        fb('POST', '/fotosVacios/' + registroId, { ts: Date.now(), from: from, data: d.dataUrl, hash: d.hash || '' }, function (errF2, stF2, respF2) {
          if (!errF2 && respF2 && respF2.name) agregadas++;
          if (--quedan === 0) {
            fb('GET', '/vaciosWeCharmer/' + registroId, null, function (eR, sR, reg) {
              var total = ((reg && reg.numFotos) || 0) + agregadas;
              fb('PATCH', '/vaciosWeCharmer/' + registroId, { numFotos: total }, function () {});
              enviarRespuesta(from, '✅ Foto(s) agregada(s) al vacío del contenedor ' + numero + ': ' + agregadas + '. Total: ' + total + '.');
            });
          }
        });
      });
    });
  }

  /* Con el número conocido: rescata las fotos estacionadas del
     remitente y crea el registro del vacío con todas las fotos. */
  function completarVacio(numero, descargadasMsg) {
    fb('GET', RUTA_PEND, null, function (eP, sP, pend) {
      /* Solo la misma tanda (arreglo 2026-12-30, igual que el
         flujo normal): lo viejo queda estacionado. */
      var todas = [];
      if (!eP && pend) {
        for (var pid in pend) {
          var pf = pend[pid];
          if (pf && pf.data && pf.ts) todas.push({ pid: pid, ts: pf.ts, data: pf.data, hash: pf.hash || '', from: pf.from || from });
        }
      }
      var tanda = RESCATE.seleccionarTanda(todas, Date.now());
      var rescatadas = tanda.map(function (pf) {
        return { data: pf.data, hash: pf.hash || '', ts: pf.ts || Date.now(), from: pf.from || from };
      });
      tanda.forEach(function (pf) { fb('DELETE', RUTA_PEND + '/' + pf.pid, null, function () {}); });
      crearRegistroVacio(numero, rescatadas.concat(listaDeDescargadas(descargadasMsg)));
    });
  }

  function crearRegistroVacio(numero, fotos) {
    /* Sin duplicar la misma imagen dentro de la misma tanda */
    var hashes = {}, limpias = [];
    (fotos || []).forEach(function (f) {
      if (!f || !f.data) return;
      if (f.hash && hashes[f.hash]) return;
      if (f.hash) hashes[f.hash] = true;
      limpias.push(f);
    });
    var registro = {
      numero: numero,
      telefono: telefono,
      nombre: nombreRem,
      fecha: hoyLA(),
      ts: Date.now(),
      estado: 'Pendiente',
      numFotos: 0
    };
    fb('POST', '/vaciosWeCharmer', registro, function (eN, sN, respN) {
      if (eN || !respN || !respN.name) {
        /* No se pierde nada: las fotos quedan estacionadas */
        estacionarLista(limpias, function () {});
        enviarRespuesta(from, 'Hubo un problema guardando el vacío del contenedor ' + numero + '. Intenta de nuevo.');
        return;
      }
      var claveReg = respN.name;
      var quedan = limpias.length, guardadas = 0;
      function terminar() {
        fb('PATCH', '/vaciosWeCharmer/' + claveReg, { numFotos: guardadas }, function () {});
        fb('PATCH', RUTA_EST, { activo: true, desde: Date.now(), ultimoRegistro: claveReg, ultimoNumero: numero, ultimoTs: Date.now() }, function () {});
        enviarRespuesta(from, '✅ Vacío registrado: contenedor ' + numero + '. Se subirá a WeCharmer y se reportará vacío.');
        if (from !== AVISO_DUENO) {
          enviarRespuesta(AVISO_DUENO, '🆕 Vacío por reportar en WeCharmer: ' + numero + ' (de ' + nombreRem + '). Quedó en cola.');
        }
      }
      if (!quedan) { terminar(); return; }
      limpias.forEach(function (f) {
        fb('POST', '/fotosVacios/' + claveReg, { ts: f.ts || Date.now(), from: f.from || from, data: f.data, hash: f.hash || '' }, function (errF, stF, respF) {
          if (!errF && respF && respF.name) guardadas++;
          if (--quedan === 0) terminar();
        });
      });
    });
  }
}

function procesarMensajeNormal(form) {
  var from = form.From || '';
  var body = form.Body || '';
  if (!from) { procesarMensajeInterno(form); return; }
  if (from === AVISO_DUENO) {
    var cmdMario = String(body || '').trim().toLowerCase().replace(/\s+/g, ' ');
    if (cmdMario === 'reporte mario' || cmdMario === 'enviar reporte' || cmdMario === 'reporte para mario') { enviarReporteMario(); return; }
    if (cmdMario === 'aviso mario') { enviarAvisoMario(); return; }
    if (cmdMario === 'aviso equipo') { enviarAvisoEquipo(); return; }
    if (cmdMario === 'alfredo') { enviarEstadoAlfredo(); return; }
    if (cmdMario.indexOf('pago alfredo') === 0) { comandoPagoAlfredoDueno(body); return; }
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
      /* Sin número en el texto: leerlo de TODAS las fotos, una
         por una (arreglo 2026-12-30). Antes el primer número
         leído se quedaba con todas las fotos del mensaje aunque
         fueran de otra carga/contenedor. */
      var idx = 0;
      var patronVisto = false;
      var resultados = [];
      function siguiente() {
        if (idx >= descargadas.length) {
          var numeros = {};
          resultados.forEach(function (r) {
            var n = RESCATE.numeroDeOCR(r.res);
            if (n) numeros[n] = r;
          });
          var distintos = Object.keys(numeros);
          if (distintos.length === 1) {
            var unico = numeros[distintos[0]];
            if (unico.res.numero) registrarConNumero(unico.res.numero, descargadas);
            else registrarCarga(unico.res.carga.numero, descargadas, unico.res.carga);
            return;
          }
          if (distintos.length > 1) {
            /* Cada número registra SOLO sus fotos; las sin número
               quedan pendientes (no se adivina de quién son). */
            var sinNumero = resultados.filter(function (r) { return !RESCATE.numeroDeOCR(r.res); })
              .map(function (r) { return r.d; });
            if (sinNumero.length) guardarPendientes(sinNumero, function () {});
            distintos.forEach(function (n) {
              var grupo = resultados.filter(function (r) { return RESCATE.numeroDeOCR(r.res) === n; });
              var fotos = grupo.map(function (r) { return r.d; });
              if (grupo[0].res.numero) registrarConNumero(grupo[0].res.numero, fotos);
              else registrarCarga(grupo[0].res.carga.numero, fotos, grupo[0].res.carga);
            });
            return;
          }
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
          resultados.push({ d: d, res: resFoto || null });
          siguiente();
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
      /* SOLO la misma tanda (arreglo 2026-12-30): antes se
         rescataban TODAS las pendientes de 12 horas y las fotos
         de 13850LD/13866LD terminaron dentro de 13870LD. Ahora
         solo el grupo reciente (huecos <=15 min, termina hace
         <=15 min); lo viejo queda estacionado, no se pega. */
      var todas = [];
      if (!errPend && pendFotos) {
        for (var pid in pendFotos) {
          var pf = pendFotos[pid];
          if (pf && pf.data && pf.ts) todas.push({ pid: pid, ts: pf.ts, from: pf.from, data: pf.data, hash: pf.hash });
        }
      }
      var entradas = RESCATE.seleccionarTanda(todas, Date.now());
      var rescatadas = [];
      function trasRescate() {
        guardarFotosDelMensaje(numero, descargadasMsg, function (idsMsg, fallo, dups) {
          flujoPrincipal(numero, rescatadas.concat(idsMsg), fallo, puertaTexto, dups, opcCarga || null);
        });
      }
      if (!entradas.length) { trasRescate(); return; }
      /* Re-OCR de cada pendiente: si trae OTRO número, no se
         adjunta y queda estacionada para revisión. */
      var q = entradas.length;
      entradas.forEach(function (pf) {
        var buf = null;
        try { buf = Buffer.from(String(pf.data).split(',').pop(), 'base64'); } catch (e) { buf = null; }
        function decidir(resOCR) {
          if (!RESCATE.puedeRescatar(resOCR, numero)) {
            console.log('Rescate: foto pendiente con número ' + RESCATE.numeroDeOCR(resOCR) + ' NO se pega a ' + numero + '; queda estacionada');
            if (--q === 0) trasRescate();
            return;
          }
          guardarRegistroFoto('/fotosVL/' + numero, { ts: pf.ts || Date.now(), from: pf.from || from, data: pf.data, hash: pf.hash || '' }, function (idR) {
            if (idR) {
              rescatadas.push(idR);
              fb('DELETE', RUTA_PEND_FOTOS + '/' + pf.pid, null, function () {});
            }
            if (--q === 0) trasRescate();
          });
        }
        if (buf && buf.length) leerNumeroDeFoto(buf, decidir);
        else decidir(null);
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
} catch (e) {
  console.log('No se pudo leer empleos.html: ' + e.message);
}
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

/* EJEMPLO de diseño (2026-12-24): copia de prueba del Sistema de Almacén
   con el nuevo diseño azul marino/dorado, para que Rodimiro lo vea en vivo
   ANTES de actualizar el real. Ruta aparte /ejemplo; no toca /almacen. */
var PAGINA_EJEMPLO = null;
try {
  PAGINA_EJEMPLO = fs.readFileSync(path.join(__dirname, 'ejemplo-almacen.html'));
} catch (e) {
  console.log('No se pudo leer ejemplo-almacen.html: ' + e.message);
}

/* EJEMPLO de diseño de Contenedores (2026-12-27): dashboard claro
   tipo SaaS para que Rodimiro lo apruebe ANTES de tocar el sistema
   real. Ruta aparte /ejemplo-contenedores; no toca /control. */
var PAGINA_EJEMPLO_CONTENEDORES = null;
try {
  PAGINA_EJEMPLO_CONTENEDORES = fs.readFileSync(path.join(__dirname, 'ejemplo-contenedores.html'));
} catch (e) {
  console.log('No se pudo leer ejemplo-contenedores.html: ' + e.message);
}

/* EJEMPLO de diseño de TODO H&P Connect (2026-12-27): estilo cristal
   azul marino/dorado en las 8 secciones, sin Vacíos, para que Rodimiro
   lo apruebe ANTES de tocar el sistema real. Ruta aparte
   /ejemplo-hp-connect; no toca /control. */
var PAGINA_EJEMPLO_HP_CONNECT = null;
try {
  PAGINA_EJEMPLO_HP_CONNECT = fs.readFileSync(path.join(__dirname, 'ejemplo-hp-connect.html'));
} catch (e) {
  console.log('No se pudo leer ejemplo-hp-connect.html: ' + e.message);
}

/* EJEMPLO de actualización de CREDIBASE (2026-12-27): diseño cristal
   azul marino/plateado, sidebar a la orilla y gráficas grandes, datos
   de ejemplo. Ruta aparte /ejemplo-credibase; no toca el real. */
var PAGINA_EJEMPLO_CREDIBASE = null;
try {
  PAGINA_EJEMPLO_CREDIBASE = fs.readFileSync(path.join(__dirname, 'ejemplo-credibase.html'));
} catch (e) {
  console.log('No se pudo leer ejemplo-credibase.html: ' + e.message);
}

/* La herramienta «Combinar Niveles 2 y 3» se sirve en /combinar (pedida
   por Rodimiro el 2026-12-21): escanear locación por locación en el PDA
   para combinar los SKU repetidos de niveles 2 y 3, con lo congelado
   marcado ❄ NO TOCAR y avance guardado en el aparato. */
var PAGINA_COMBINAR = null;
try {
  PAGINA_COMBINAR = fs.readFileSync(path.join(__dirname, 'combinar.html'));
} catch (e) {
  console.log('No se pudo leer combinar.html: ' + e.message);
}

/* Cuentas de lumpers + manager Jose Mata (2026-12-30): pagina
   /lumpers y API /api/lumper/*, mismos datos /vl del bot. */
var PAGINA_LUMPERS = null;
try { PAGINA_LUMPERS = fs.readFileSync(path.join(__dirname, 'lumpers.html')); }
catch (e) { console.log('No se pudo leer lumpers.html: ' + e.message); }
var LUMPERS = require('./lumpers').crear({
  fb: fb, leerNumeroDeFoto: leerNumeroDeFoto, hoyLA: hoyLA,
  normalizarNumero: normalizarNumero, extraerContenedor: extraerContenedor,
  extraerCargaTexto: extraerCargaTexto, duenoTel: AVISO_DUENO
});
function apiLumper(req, res, ruta) {
  var trozos = [], total = 0;
  req.on('data', function (t) { total += t.length; if (total > 25 * 1024 * 1024) req.destroy(); else trozos.push(t); });
  req.on('end', function () {
    var body = {};
    try { body = JSON.parse(Buffer.concat(trozos).toString('utf8') || '{}'); } catch (e) {}
    var fn = { '/api/lumper/registro': LUMPERS.registro, '/api/lumper/login': LUMPERS.login,
      '/api/lumper/datos': LUMPERS.datos, '/api/lumper/reportar': LUMPERS.reportar,
      '/api/lumper/reporte': LUMPERS.subirReporte, '/api/lumper/companero': LUMPERS.agregarCompanero,
      '/api/lumper/desactivar': LUMPERS.desactivar }[ruta];
    if (!fn) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end('{"error":"Ruta no encontrada"}'); return; }
    fn(body, function (err, datos) {
      res.writeHead(err ? 400 : 200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(err || datos || {}));
    });
  });
}


/* Sirve una página HTML comprimida con gzip cuando el navegador lo
   acepta (2026-12-17): la página de control pesa ~1 MB y con señal
   débil de celular no terminaba de bajar; con gzip baja ~3 veces
   menos. La versión comprimida se cachea junto al buffer. */
function enviarPagina(req, res, buf) {
  var ae = String((req.headers && req.headers['accept-encoding']) || '');
  if (ae.indexOf('gzip') !== -1) {
    if (!buf.__gz) { try { buf.__gz = zlib.gzipSync(buf, { level: 9 }); } catch (e) { buf.__gz = null; } }
    if (buf.__gz) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Encoding': 'gzip', 'Vary': 'Accept-Encoding' });
      res.end(buf.__gz);
      return;
    }
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(buf);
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
      enviarPagina(req, res, PAGINA_HORAS);
    } else {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Página de horas no disponible');
    }
    return;
  }

  if (req.method === 'GET' && (ruta === '/lumpers' || ruta === '/lumpers.html')) {
    if (PAGINA_LUMPERS) enviarPagina(req, res, PAGINA_LUMPERS);
    else { res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('Pagina de lumpers no disponible'); }
    return;
  }
  if (req.method === 'POST' && ruta.indexOf('/api/lumper/') === 0) { apiLumper(req, res, ruta); return; }

  if (req.method === 'GET' && (ruta === '/control' || ruta === '/control.html')) {
    if (PAGINA_CONTROL) {
      enviarPagina(req, res, PAGINA_CONTROL);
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
      enviarPagina(req, res, PAGINA_EMPLEOS);
    } else {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Página de empleos no disponible');
    }
    return;
  }

  if (req.method === 'GET' && (ruta === '/cajas' || ruta === '/cajas.html')) {
    if (PAGINA_CAJAS) {
      enviarPagina(req, res, PAGINA_CAJAS);
    } else {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Página de registro de cajas no disponible');
    }
    return;
  }

  if (req.method === 'GET' && (ruta === '/almacen' || ruta === '/almacen.html' || ruta === '/almacen-vivo' || ruta === '/almacen-vivo.html')) { // dos ventanas, un solo archivo: /almacen inventario, /almacen-vivo solo rastreo de pickers
    if (PAGINA_ALMACEN) {
      enviarPagina(req, res, PAGINA_ALMACEN);
    } else {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Página del sistema de almacén no disponible');
    }
    return;
  }

  if (req.method === 'GET' && (ruta === '/ejemplo' || ruta === '/ejemplo.html')) { // ejemplo de diseño, aparte del sistema en vivo
    if (PAGINA_EJEMPLO) {
      enviarPagina(req, res, PAGINA_EJEMPLO);
    } else {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Página de ejemplo no disponible');
    }
    return;
  }

  if (req.method === 'GET' && (ruta === '/ejemplo-contenedores' || ruta === '/ejemplo-contenedores.html')) { // ejemplo de diseño, aparte del sistema en vivo
    if (PAGINA_EJEMPLO_CONTENEDORES) {
      enviarPagina(req, res, PAGINA_EJEMPLO_CONTENEDORES);
    } else {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Página de ejemplo de contenedores no disponible');
    }
    return;
  }

  if (req.method === 'GET' && (ruta === '/ejemplo-hp-connect' || ruta === '/ejemplo-hp-connect.html')) { // ejemplo de diseño, aparte del sistema en vivo
    if (PAGINA_EJEMPLO_HP_CONNECT) {
      enviarPagina(req, res, PAGINA_EJEMPLO_HP_CONNECT);
    } else {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Página de ejemplo de H&P Connect no disponible');
    }
    return;
  }

  if (req.method === 'GET' && (ruta === '/ejemplo-credibase' || ruta === '/ejemplo-credibase.html')) { // ejemplo de diseño CREDIBASE, aparte del real
    if (PAGINA_EJEMPLO_CREDIBASE) {
      enviarPagina(req, res, PAGINA_EJEMPLO_CREDIBASE);
    } else {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Página de ejemplo de CREDIBASE no disponible');
    }
    return;
  }

  if (req.method === 'GET' && (ruta === '/combinar' || ruta === '/combinar.html')) {
    if (PAGINA_COMBINAR) {
      enviarPagina(req, res, PAGINA_COMBINAR);
    } else {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Página de combinar no disponible');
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

  /* /webhook = número de H&P (flujo completo de siempre).
     /webhook-credibase = número nuevo SOLO de CREDIBASE: el
     mensaje va únicamente a procesarMensajeCredibase. */
  if (req.method === 'POST' && (ruta === '/webhook' || ruta === '/webhook-credibase')) {
    var esCredibase = ruta === '/webhook-credibase';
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
        try {
          if (esCredibase) procesarMensajeCredibase(form);
          else procesarMensaje(form);
        }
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
