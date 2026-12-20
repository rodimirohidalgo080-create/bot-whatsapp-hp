/* ============================================================
   credibase-solicitud.js — Solicitud de crédito por WhatsApp
   Pedido por Rodimiro el 2026-12-19: que el bot haga lo mismo
   que la página de clientes de CREDIBASE. Si alguien le escribe
   «hola» o «crédito», el bot le va pidiendo la información
   paso a paso (nombre, teléfono, identificación, domicilio,
   referencia, referido, cuánto necesita y las 3 fotos: ID,
   comprobante y selfie) y al completar, la solicitud se envía
   sola al sistema CREDIBASE (base aparte, /solicitudes) y se
   le avisa al dueño.
   - El estado de la plática vive en la base de CREDIBASE
     (/estadosBot/<últimos 10 dígitos del número>).
   - NO se activa para los DUEÑOS de CREDIBASE: sus números
     se leen de /config/avisos en la propia base de CREDIBASE
     (más el avisoDueno que pasa server.js). A un dueño se le
     saluda una sola vez y jamás se le piden datos de cliente
     (bug 2026-12-19: a Alfredo, dueño, le pidió su INE).
     Tampoco se activa para Mario ni para el equipo de H&P
     (lumpers): eso lo decide server.js con esEquipo.
   ============================================================ */
'use strict';

var CB_BASE = 'https://sistema-de-prestamos-ae72b-default-rtdb.firebaseio.com';
var CB_KEY = 'AIzaSyC9i7tSIjeqAC1GY-ImYyqTqYP5BTkkolg';
var VENTANA_ESTADO = 24 * 60 * 60 * 1000;

function digitos(t) { return String(t || '').replace(/\D/g, ''); }
function ultimos10(t) { var d = digitos(t); return d.length > 10 ? d.slice(-10) : d; }
function norm(t) {
  var s = String(t || '').toLowerCase();
  try { s = s.normalize('NFD').replace(/[̀-ͯ]/g, ''); } catch (e) {}
  return s.trim();
}
function dinero(n, mon) {
  var v = Math.round((Number(n) || 0) * 100) / 100;
  return '$' + v.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 }) + ' ' + (mon || 'MXN');
}
function esDisparador(texto) {
  var t = norm(texto);
  return /\bhola\b/.test(t) || /\bhello\b/.test(t) || /\bbuenas\b/.test(t) || /\bcredito\b/.test(t) || /\bprestamo\b/.test(t) || /\bloan\b/.test(t);
}
function extraerMonto(texto) {
  var t = norm(texto).replace(/[$,]/g, '');
  var m = t.match(/(\d+(?:\.\d+)?)\s*mil\b/);
  if (m) return Math.round(parseFloat(m[1]) * 1000);
  m = t.match(/\d+(?:\.\d+)?/);
  if (m) return Math.round(parseFloat(m[0]));
  return null;
}

/* Tipo de crédito (pedido de Rodimiro 2026-12-19): el cliente
   elige SEMANAL o EXPRÉS (16 pagos diarios). El exprés tiene
   tope: $5,000 MXN o $250 USD (equivalente simple). */
var TOPE_EXPRES = { MXN: 5000, USD: 250 };
var PREGUNTA_TIPO = '¿Qué tipo de crédito quieres?\n' +
  '1) Semanal — pagos cada semana (25% de interés)\n' +
  '2) Exprés — 16 pagos diarios (8% de interés, máximo $5,000)\n' +
  'Contesta 1 o 2.';
function parseTipoCredito(t) {
  if (/\bexpres\b/.test(t) || /(^|\D)2(\D|$)/.test(t)) return 'expres';
  if (/\bsemanal\b/.test(t) || /(^|\D)1(\D|$)/.test(t)) return 'semanal';
  return null;
}

/* Reduce la foto a máx. 1000px JPEG (como la página). Si algo
   falla, regresa null y el llamador usa la foto original. */
function reducirFoto(buffer, cb) {
  try {
    var Jimp = require('jimp').Jimp;
    Jimp.read(buffer).then(function (img) {
      try {
        if (img.bitmap && (img.bitmap.width > 1000 || img.bitmap.height > 1000)) {
          if (img.scaleToFit) img.scaleToFit({ w: 1000, h: 1000 });
        }
        if (img.quality) { try { img.quality(82); } catch (e) {} }
      } catch (e) {}
      var r = img.getBase64('image/jpeg');
      if (r && typeof r.then === 'function') r.then(function (b64) { cb(b64); }).catch(function () { cb(null); });
      else cb(null);
    }).catch(function () { cb(null); });
  } catch (e) { cb(null); }
}

function crear(deps) {
  var peticion = deps.peticion;
  var enviarRespuesta = deps.enviarRespuesta;
  /* Si server.js pasa enviarRespuestaCB, TODOS los mensajes de
     este flujo salen por ahí (desde el número propio de
     CREDIBASE cuando esté configurado). Sin ese dep, se usa
     enviarRespuesta de siempre: comportamiento idéntico. */
  var enviarRespuestaCB = deps.enviarRespuestaCB || null;
  function responder(to, texto) {
    if (enviarRespuestaCB) enviarRespuestaCB(to, texto);
    else enviarRespuesta(to, texto);
  }
  var descargarFoto = deps.descargarFoto;
  var avisoDueno = deps.avisoDueno || '';
  var esEquipo = deps.esEquipo || function (from, cb) { cb(false); };
  var _tok = null, _tokExp = 0;

  function asegurarToken(cb) {
    if (_tok && Date.now() < _tokExp) { cb(_tok); return; }
    var cuerpo = JSON.stringify({ returnSecureToken: true });
    peticion('https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=' + CB_KEY, {
      metodo: 'POST', headers: { 'Content-Type': 'application/json' }, cuerpo: cuerpo
    }, function (err, status, buf) {
      var j = null; try { j = JSON.parse(buf.toString('utf8')); } catch (e) {}
      if (!err && j && j.idToken) {
        _tok = j.idToken;
        _tokExp = Date.now() + ((parseInt(j.expiresIn, 10) || 3600) - 120) * 1000;
        cb(_tok);
      } else cb(null);
    });
  }

  function cbFb(metodo, ruta, cuerpo, cb) {
    asegurarToken(function (tok) {
      if (!tok) { cb(new Error('sin token CREDIBASE')); return; }
      var headers = {}, payload = null;
      if (cuerpo !== null && cuerpo !== undefined) { payload = JSON.stringify(cuerpo); headers['Content-Type'] = 'application/json'; }
      peticion(CB_BASE + ruta + '.json?auth=' + encodeURIComponent(tok), { metodo: metodo, headers: headers, cuerpo: payload }, function (err, status, buf) {
        if (err) { cb(err); return; }
        var json = null; try { json = JSON.parse(buf.toString('utf8')); } catch (e) {}
        cb(null, status, json);
      });
    });
  }

  function mismoNumero(a, b) { var x = ultimos10(a), y = ultimos10(b); return x.length >= 10 && x === y; }

  /* ---------- Dueños de CREDIBASE ----------
     Los números de los dueños viven en la base de CREDIBASE,
     en /config/avisos ({rody: 'whatsapp:+1…', alfredo:
     'whatsapp:+52…'}): son los mismos a los que les llegan
     las notificaciones de solicitudes, aprobaciones y pagos.
     Un dueño que escribe «hola» solo quiere abrir su ventana
     de avisos, NO pedir un crédito. La lectura va con caché
     de 60 s, como el número del bot en credibase-avisos.js. */
  var _avisosCache, _avisosCacheTs = 0;
  function leerAvisos(cb) {
    if (_avisosCache !== undefined && (Date.now() - _avisosCacheTs) < 60000) { cb(_avisosCache); return; }
    cbFb('GET', '/config/avisos', null, function (e, s, cfg) {
      _avisosCache = (!e && cfg && typeof cfg === 'object') ? cfg : {};
      _avisosCacheTs = Date.now();
      cb(_avisosCache);
    });
  }
  /* cb({nombre}) si el remitente es dueño de CREDIBASE;
     cb(null) si no lo es. Compara por últimos 10 dígitos.
     También cuenta el número del dueño principal (deps
     avisoDueno = AVISO_DUENO en server.js) por si /config/
     avisos no lo trajera. El nombre sale de la clave de
     /config/avisos («rody», «alfredo») capitalizada. */
  function esDueno(from, cb) {
    leerAvisos(function (cfg) {
      var hallado = null;
      Object.keys(cfg || {}).forEach(function (k) {
        if (!hallado && cfg[k] && mismoNumero(from, cfg[k])) {
          var n = String(k || '').trim();
          hallado = { nombre: n ? n.charAt(0).toUpperCase() + n.slice(1) : '' };
        }
      });
      if (hallado) { cb(hallado); return; }
      if (avisoDueno && mismoNumero(from, avisoDueno)) { cb({ nombre: '' }); return; }
      cb(null);
    });
  }
  var _saludoDueno = {};
  function mensajeDueno(nombre) {
    return 'Hola' + (nombre ? ' ' + nombre : '') + ', este es el bot de CREDIBASE. Por aquí te van a llegar las notificaciones de solicitudes, aprobaciones y pagos. Los clientes que quieran un crédito me escriben por este mismo número.';
  }

  function leerEstado(clave, cb) { cbFb('GET', '/estadosBot/' + clave, null, function (e, s, j) { cb(!e && j ? j : null); }); }
  function guardarEstado(clave, est, cb) { est.ts = Date.now(); cbFb('PUT', '/estadosBot/' + clave, est, function () { if (cb) cb(); }); }
  function borrarEstado(clave, cb) { cbFb('DELETE', '/estadosBot/' + clave, null, function () { if (cb) cb(); }); }

  var PREGUNTAS_FOTO = {
    fotoId: 'Ahora necesito una foto de tu identificación (INE, licencia o pasaporte), que se vea clara.',
    fotoComprobante: 'Ahora una foto de tu comprobante de domicilio (recibo de luz, agua o teléfono).',
    fotoSelfie: 'Por último, mándame una selfie: una foto de tu cara con la cámara de frente.'
  };
  var SIGUIENTE_FOTO = { fotoId: 'fotoComprobante', fotoComprobante: 'fotoSelfie', fotoSelfie: 'confirmar' };

  function resumen(d) {
    return 'Este es el resumen de tu solicitud:\n' +
      '• Nombre: ' + d.nombre + '\n' +
      '• Teléfono: ' + d.telefono + '\n' +
      '• Identificación: ' + d.identificacion + '\n' +
      '• Domicilio: ' + d.domicilio + '\n' +
      '• Referencia: ' + d.referencia + '\n' +
      '• Te refirió: ' + (d.referidoPor || 'Nadie') + '\n' +
      '• Cantidad que pides: ' + dinero(d.montoSolicitado, d.monedaSolicitada) + '\n' +
      '• Tipo de crédito: ' + (d.tipoCredito === 'expres' ? 'Exprés (16 pagos diarios)' : 'Semanal') + '\n\n' +
      '¿Está todo correcto? Contesta SÍ para enviar tu solicitud, o NO para empezar de nuevo.';
  }

  function enviarSolicitud(from, clave, est) {
    var d = est.datos;
    var sol = {
      nombre: d.nombre, telefono: d.telefono, identificacion: d.identificacion,
      domicilio: d.domicilio, referencia: d.referencia, referidoPor: d.referidoPor || '',
      montoSolicitado: d.montoSolicitado, monedaSolicitada: d.monedaSolicitada,
      tipoCredito: d.tipoCredito || 'semanal',
      fotoId: d.fotoId, fotoComprobante: d.fotoComprobante, fotoSelfie: d.fotoSelfie,
      fecha: new Date().toISOString(), estado: 'pendiente', notificacion: 'pendiente', origen: 'whatsapp'
    };
    cbFb('POST', '/solicitudes', sol, function (e) {
      if (e) {
        responder(from, 'Hubo un problema al enviar tu solicitud. Contesta SÍ en un momento para intentarlo de nuevo, por favor.');
        return;
      }
      borrarEstado(clave, function () {
        responder(from, '✅ ¡Listo, ' + String(d.nombre).split(' ')[0] + '! Tu solicitud de crédito quedó enviada. Los dueños la revisan en menos de 24 horas y te avisamos por este mismo WhatsApp.');
        if (avisoDueno) responder(avisoDueno, '📋 Nueva solicitud de crédito por WhatsApp: ' + d.nombre + ' pide ' + dinero(d.montoSolicitado, d.monedaSolicitada) + ' (crédito ' + (d.tipoCredito === 'expres' ? 'exprés, 16 pagos diarios' : 'semanal') + '). Ya está en CREDIBASE, en Solicitudes.');
      });
    });
  }

  function pasoFoto(from, clave, est, urls) {
    var paso = est.paso;
    if (!urls.length) { responder(from, PREGUNTAS_FOTO[paso] + '\n(Mándala como foto en este chat, por favor.)'); return; }
    descargarFoto(urls[0].url, urls[0].tipo, function (foto) {
      if (!foto) { responder(from, 'No pude descargar tu foto. Mándala de nuevo, por favor.'); return; }
      reducirFoto(foto.buffer, function (reducida) {
        est.datos[paso] = reducida || foto.dataUrl;
        var sig = SIGUIENTE_FOTO[paso];
        est.paso = sig;
        guardarEstado(clave, est, function () {
          if (sig === 'confirmar') responder(from, resumen(est.datos));
          else responder(from, 'Recibida 👍\n' + PREGUNTAS_FOTO[sig]);
        });
      });
    });
  }

  function seguirPaso(from, clave, est, body, urls) {
    var t = norm(body);
    var d = est.datos;
    function avanzar(paso, mensaje) {
      est.paso = paso;
      guardarEstado(clave, est, function () { if (mensaje) responder(from, mensaje); });
    }
    switch (est.paso) {
      case 'nombre': {
        var nombre = String(body || '').trim();
        if (nombre.length < 3) { responder(from, '¿Cuál es tu nombre completo?'); return; }
        d.nombre = nombre;
        avanzar('telefono', 'Gracias, ' + nombre.split(' ')[0] + '. ¿Tu número de teléfono es el ' + d.telefonoWhats + ' de este WhatsApp? Contesta SÍ, o escribe el número correcto.');
        return;
      }
      case 'telefono': {
        if (t === 'si') { d.telefono = d.telefonoWhats; }
        else {
          var digs = digitos(body);
          if (digs.length < 10) { responder(from, 'Necesito un número de teléfono válido de 10 dígitos. ¿Cuál es tu número?'); return; }
          d.telefono = digs;
        }
        avanzar('identificacion', '¿Cuál es el número de tu identificación? (el de tu INE, licencia o pasaporte)');
        return;
      }
      case 'identificacion': {
        var idn = String(body || '').trim();
        if (idn.length < 4) { responder(from, '¿Cuál es el número de tu identificación?'); return; }
        d.identificacion = idn;
        avanzar('domicilio', '¿Cuál es tu domicilio completo? (calle, número, colonia y ciudad)');
        return;
      }
      case 'domicilio': {
        var dom = String(body || '').trim();
        if (dom.length < 8) { responder(from, '¿Cuál es tu domicilio completo? (calle, número, colonia y ciudad)'); return; }
        d.domicilio = dom;
        avanzar('referencia', 'Dame una referencia personal: el nombre y teléfono de alguien que te conozca.');
        return;
      }
      case 'referencia': {
        var ref = String(body || '').trim();
        if (ref.length < 5) { responder(from, 'Dame una referencia personal: nombre y teléfono de alguien que te conozca.'); return; }
        d.referencia = ref;
        avanzar('referido', '¿Quién te recomendó con nosotros? Si nadie te recomendó, escribe NADIE.');
        return;
      }
      case 'referido': {
        var ref2 = String(body || '').trim();
        d.referidoPor = (t === 'nadie' || t === 'ninguno') ? '' : ref2;
        avanzar('monto', '¿Cuánto dinero necesitas?');
        return;
      }
      case 'monto': {
        var monto = extraerMonto(body);
        if (!monto || monto <= 0) { responder(from, '¿Cuánto dinero necesitas? Escríbeme la cantidad, por ejemplo: 20000 o 20 mil.'); return; }
        d.montoSolicitado = monto;
        avanzar('moneda', '¿La cantidad es en pesos o en dólares? Contesta PESOS o DÓLARES.');
        return;
      }
      case 'moneda': {
        if (/dolar|usd/.test(t)) d.monedaSolicitada = 'USD';
        else if (/peso|mxn/.test(t)) d.monedaSolicitada = 'MXN';
        else { responder(from, 'Contesta PESOS o DÓLARES, por favor.'); return; }
        avanzar('tipoCredito', PREGUNTA_TIPO);
        return;
      }
      case 'tipoCredito': {
        var tipo = parseTipoCredito(t);
        if (!tipo) {
          d.tipoIntentos = (d.tipoIntentos || 0) + 1;
          guardarEstado(clave, est, function () {
            responder(from, 'No te entendí. Contesta 1 para Semanal (pagos cada semana) o 2 para Exprés (16 pagos diarios).');
          });
          return;
        }
        if (tipo === 'expres') {
          var tope = TOPE_EXPRES[d.monedaSolicitada] || TOPE_EXPRES.MXN;
          if ((d.montoSolicitado || 0) > tope) {
            /* El monto no cabe en el exprés: se avisa el tope
               y se vuelve a preguntar el monto, sin avanzar. */
            avanzar('montoExpres', d.monedaSolicitada === 'USD'
              ? '⚠️ El crédito Exprés es de máximo $5,000 MXN, que en dólares son $250 USD. ¿Cuánto dinero necesitas? (máximo $250)'
              : '⚠️ El crédito Exprés es de máximo $5,000 MXN. ¿Cuánto dinero necesitas? (máximo $5,000)');
            return;
          }
        }
        d.tipoCredito = tipo;
        avanzar('fotoId', 'Perfecto. Ahora te voy a pedir 3 fotos, una por una.\n' + PREGUNTAS_FOTO.fotoId);
        return;
      }
      case 'montoExpres': {
        var montoE = extraerMonto(body);
        if (!montoE || montoE <= 0) { responder(from, '¿Cuánto dinero necesitas? Escríbeme la cantidad, por ejemplo: 4000 o 4 mil.'); return; }
        var topeE = TOPE_EXPRES[d.monedaSolicitada] || TOPE_EXPRES.MXN;
        if (montoE > topeE) {
          responder(from, d.monedaSolicitada === 'USD'
            ? '⚠️ El crédito Exprés es de máximo $250 USD. Escríbeme una cantidad de $250 USD o menos.'
            : '⚠️ El crédito Exprés es de máximo $5,000 MXN. Escríbeme una cantidad de $5,000 o menos.');
          return;
        }
        d.montoSolicitado = montoE;
        d.tipoCredito = 'expres';
        avanzar('fotoId', 'Perfecto. Ahora te voy a pedir 3 fotos, una por una.\n' + PREGUNTAS_FOTO.fotoId);
        return;
      }
      case 'fotoId': case 'fotoComprobante': case 'fotoSelfie':
        pasoFoto(from, clave, est, urls);
        return;
      case 'confirmar': {
        if (t === 'si') { enviarSolicitud(from, clave, est); return; }
        if (t === 'no') {
          borrarEstado(clave, function () { responder(from, 'Sin problema, borré tus datos. Si quieres empezar de nuevo, escribe HOLA.'); });
          return;
        }
        responder(from, 'Contesta SÍ para enviar tu solicitud, o NO para empezar de nuevo.');
        return;
      }
      default:
        borrarEstado(clave, function () {});
        return;
    }
  }

  /* Punto de entrada: hecho(true) si el mensaje es de este flujo. */
  function atender(form, hecho) {
    var from = form.From || '';
    var body = form.Body || '';
    var clave = ultimos10(from);
    if (!clave || clave.length < 10) { hecho(false); return; }
    var numMedia = parseInt(form.NumMedia || '0', 10) || 0;
    var urls = [];
    for (var i = 0; i < numMedia; i++) {
      if (form['MediaUrl' + i]) urls.push({ url: form['MediaUrl' + i], tipo: form['MediaContentType' + i] || '' });
    }
    esDueno(from, function (dueno) {
      if (dueno) {
        /* Un dueño NUNCA entra al flujo de solicitud de
           clientes. Si traía un estado atrapado (la solicitud
           ya le había arrancado), se borra. Si escribió un
           disparador («hola», «crédito»…) o traía estado, se
           le saluda UNA sola vez por conversación y el mensaje
           queda atendido aquí. Un texto suelto que no es
           disparador ni continuación NO se desvía, para que
           en el número de H&P el dueño siga con sus comandos
           normales. */
        leerEstado(clave, function (est) {
          if (est) borrarEstado(clave, function () {});
          if (est || esDisparador(body)) {
            if (!_saludoDueno[clave]) {
              _saludoDueno[clave] = true;
              responder(from, mensajeDueno(dueno.nombre));
            }
            hecho(true); return;
          }
          hecho(false);
        });
        return;
      }
      leerEstado(clave, function (est) {
        if (est && (Date.now() - (est.ts || 0)) > VENTANA_ESTADO) est = null;
        if (est) {
          var t = norm(body);
          if (t === 'cancelar') {
            borrarEstado(clave, function () { responder(from, 'Solicitud cancelada. Cuando quieras empezar de nuevo, escribe HOLA.'); });
            hecho(true); return;
          }
          try { seguirPaso(from, clave, est, body, urls); } catch (e) { console.log('[CREDIBASE solicitud] Error en paso: ' + e.message); }
          hecho(true); return;
        }
        if (!esDisparador(body)) { hecho(false); return; }
        esEquipo(from, function (equipo) {
          if (equipo) { hecho(false); return; }
          var nuevo = { paso: 'nombre', datos: { telefonoWhats: digitos(from) }, ts: Date.now() };
          guardarEstado(clave, nuevo, function () {
            responder(from, 'Hola, bienvenido a CREDIBASE. Te ayudo con tu solicitud de crédito: te voy a pedir tus datos uno por uno y al final tu solicitud se envía sola con los dueños. Si quieres cancelar en cualquier momento, escribe CANCELAR.\n\nPrimero: ¿cuál es tu nombre completo?');
          });
          hecho(true);
        });
      });
    });
  }

  return { atender: atender, _esDisparador: esDisparador, _extraerMonto: extraerMonto, _parseTipoCredito: parseTipoCredito, _esDueno: esDueno, _mensajeDueno: mensajeDueno };
}

module.exports = { crear: crear };
