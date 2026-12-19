/* ============================================================
   credibase-avisos.js — Avisos de CREDIBASE por WhatsApp
   Pedido por Rodimiro el 2026-12-19: cuando en CREDIBASE se
   aprueba o rechaza una solicitud (crédito nuevo o préstamo),
   el bot le avisa al cliente por WhatsApp: «tu crédito ha sido
   aprobado», su número de cliente, su usuario y PIN, y el link
   del portal. También atiende al cliente si le escribe primero
   al bot (le entrega su aviso pendiente o el estado de su
   solicitud) sin tocar los flujos de H&P.
   - Lee/escribe SOLO la base de CREDIBASE (proyecto aparte).
   - La cola es el campo «notificacion» de cada solicitud:
     pendiente → enviada | error.
   - Revisa la cola al arrancar y cada 5 minutos.
   - Número propio: si en la base de CREDIBASE existe
     /config/bot con campo «numero» («whatsapp:+1XXXXXXXXXX»),
     los avisos salen DESDE ese número (el bot dedicado de
     CREDIBASE). Si no existe o está vacío, salen desde el
     número de H&P de siempre (deps.twilioFrom), sin cambios.
   ============================================================ */
'use strict';

var CB_BASE = 'https://sistema-de-prestamos-ae72b-default-rtdb.firebaseio.com';
var CB_KEY = 'AIzaSyC9i7tSIjeqAC1GY-ImYyqTqYP5BTkkolg';
var PORTAL = 'https://credibase.onrender.com/clientes.html';

function digitos(t) { return String(t || '').replace(/\D/g, ''); }
function ultimos10(t) { var d = digitos(t); return d.length > 10 ? d.slice(-10) : d; }
function mismoNumero(a, b) { var x = ultimos10(a), y = ultimos10(b); return x.length >= 10 && x === y; }
function aWhats(t) {
  var d = digitos(t);
  if (d.length === 10) d = '52' + d;              /* cliente de México sin lada */
  return 'whatsapp:+' + d;
}
function dinero(n) {
  var v = Math.round((Number(n) || 0) * 100) / 100;
  return '$' + v.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
}

function crear(deps) {
  var peticion = deps.peticion;
  var SID = deps.twilioSid || '', TOKEN = deps.twilioToken || '', FROM = deps.twilioFrom || 'whatsapp:+19093613495';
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

  /* Número propio del bot de CREDIBASE: se lee de /config/bot
     (campo «numero») en la base de CREDIBASE, con caché de 60 s.
     cb('whatsapp:+1...') si está configurado y es válido;
     cb(null) si no hay número (todo sigue como antes). */
  var _botCache, _botCacheTs = 0;
  function numeroBot(cb) {
    if (_botCache !== undefined && (Date.now() - _botCacheTs) < 60000) { cb(_botCache); return; }
    cbFb('GET', '/config/bot', null, function (e, s, cfg) {
      var num = null;
      if (!e && cfg && typeof cfg.numero === 'string') {
        var limpio = cfg.numero.replace(/\s+/g, '');
        if (limpio && limpio.indexOf('whatsapp:') !== 0 && limpio.charAt(0) === '+') limpio = 'whatsapp:' + limpio;
        if (/^whatsapp:\+\d{7,15}$/.test(limpio)) num = limpio;
      }
      _botCache = num; _botCacheTs = Date.now();
      cb(num);
    });
  }

  function enviarWhats(toWhats, texto, cb) {
    if (!SID || !TOKEN) { console.log('[CREDIBASE sin Twilio] Para ' + toWhats + ': ' + texto); if (cb) cb(false); return; }
    numeroBot(function (numBot) {
      var cuerpo = new URLSearchParams({ From: numBot || FROM, To: toWhats, Body: texto }).toString();
      peticion('https://api.twilio.com/2010-04-01/Accounts/' + SID + '/Messages.json', {
        metodo: 'POST',
        headers: { 'Authorization': 'Basic ' + Buffer.from(SID + ':' + TOKEN).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(cuerpo) },
        cuerpo: cuerpo
      }, function (err, status) {
        if (err || status >= 300) console.log('[CREDIBASE] Error mandando aviso a ' + toWhats + ': ' + (err ? err.message : 'HTTP ' + status));
        if (cb) cb(!err && status < 300);
      });
    });
  }

  function msgAprobacion(s) {
    return '🎉 ¡Hola ' + (s.nombre || '') + '! Tu crédito en CREDIBASE fue APROBADO.\n' +
      'Tu número de cliente: ' + (s.numeroCliente || '') + '\n' +
      'Tu límite de crédito: ' + dinero(s.limiteCredito || 0) + '\n' +
      'Entra a tu cuenta aquí: ' + PORTAL + '\n' +
      'Usuario: ' + (s.portalUsuario || '') + '\nPIN: ' + (s.portalPin || '') + '\n' +
      'Ahí puedes ver cuánto debes, cuánto has pagado y pedir préstamos.';
  }
  function msgRechazo(s) {
    return 'Hola ' + (s.nombre || '') + ', gracias por aplicar a CREDIBASE. Esta vez tu crédito no fue aprobado. Si crees que es un error, respóndenos por aquí.';
  }
  function msgSolPrest(s, nombre) {
    var tipo = s.tipo === 'renovacion' ? 'renovación' : (s.tipo === 'refinanciamiento' ? 'refinanciamiento' : 'préstamo');
    if (s.estado === 'aprobada') return '✅ ¡Hola ' + nombre + '! Tu solicitud de ' + tipo + ' por ' + dinero(s.monto) + ' fue APROBADA en CREDIBASE. Entra a tu cuenta para ver el detalle: ' + PORTAL;
    return 'Hola ' + nombre + ', tu solicitud de ' + tipo + ' por ' + dinero(s.monto) + ' en CREDIBASE no fue aprobada esta vez. Entra a tu cuenta para más detalle: ' + PORTAL;
  }

  /* Procesa la cola de avisos (solicitudes y solicitudesPrestamo). */
  function procesarAvisos(fin) {
    fin = fin || function () {};
    cbFb('GET', '/solicitudes', null, function (e, s, sols) {
      sols = (!e && sols) || {};
      cbFb('GET', '/solicitudesPrestamo', null, function (e2, s2, sps) {
        sps = (!e2 && sps) || {};
        cbFb('GET', '/personas', null, function (e3, s3, personas) {
          personas = (!e3 && personas) || {};
          var cola = [];
          Object.keys(sols).forEach(function (id) {
            var x = sols[id];
            if (x.notificacion === 'pendiente' && (x.estado === 'aprobada' || x.estado === 'rechazada') && x.telefono) {
              cola.push({ ruta: '/solicitudes/' + id, to: aWhats(x.telefono), texto: x.estado === 'aprobada' ? msgAprobacion(x) : msgRechazo(x) });
            }
          });
          Object.keys(sps).forEach(function (id) {
            var x = sps[id];
            if (x.notificacion === 'pendiente' && (x.estado === 'aprobada' || x.estado === 'rechazada')) {
              var per = personas[x.personaId] || {};
              if (per.telefono) cola.push({ ruta: '/solicitudesPrestamo/' + id, to: aWhats(per.telefono), texto: msgSolPrest(x, per.nombre || '') });
            }
          });
          if (!cola.length) { fin(0); return; }
          var i = 0, enviados = 0;
          (function sig() {
            if (i >= cola.length) { fin(enviados); return; }
            var item = cola[i++];
            enviarWhats(item.to, item.texto, function (okEnvio) {
              if (okEnvio) enviados++;
              cbFb('PATCH', item.ruta, { notificacion: okEnvio ? 'enviada' : 'error' }, function () { sig(); });
            });
          })();
        });
      });
    });
  }

  /* Si quien escribe es un cliente o aplicante de CREDIBASE, se le
     atiende aquí (aviso pendiente o estado) y el mensaje NO sigue
     a los flujos de H&P. hecho(true) = mensaje atendido. */
  function atenderCliente(form, hecho) {
    var from = form.From || '';
    if (!from) { hecho(false); return; }
    cbFb('GET', '/solicitudes', null, function (e, s, sols) {
      sols = (!e && sols) || {};
      cbFb('GET', '/personas', null, function (e2, s2, personas) {
        personas = (!e2 && personas) || {};
        var miSol = null, miPersona = null;
        Object.keys(sols).forEach(function (id) { if (mismoNumero(sols[id].telefono, from)) miSol = sols[id]; });
        Object.keys(personas).forEach(function (id) { var p = personas[id]; if (p.portalUsuario && mismoNumero(p.telefono, from)) miPersona = p; });
        if (!miSol && !miPersona) { hecho(false); return; }
        /* Primero entrega cualquier aviso pendiente (aprobación, etc.) */
        procesarAvisos(function () {
          cbFb('GET', '/solicitudes', null, function (e3, s3, sols2) {
            var solAct = null;
            Object.keys(sols2 || {}).forEach(function (id) { if (mismoNumero(sols2[id].telefono, from)) solAct = sols2[id]; });
            var yaAvisado = (solAct && solAct.notificacion === 'enviada') || (miSol && miSol.notificacion === 'enviada');
            if (yaAvisado) { hecho(true); return; }
            if (miPersona) {
              enviarWhats(from, 'Hola ' + (miPersona.nombre || '') + ' 👋 Tu cuenta de CREDIBASE está activa. Tu número de cliente: ' + (miPersona.numeroCliente || '—') + '. Entra aquí: ' + PORTAL + ' con tu usuario: ' + (miPersona.portalUsuario || ''));
            } else if (solAct && solAct.estado === 'pendiente') {
              enviarWhats(from, 'Hola ' + (solAct.nombre || '') + ' 👋 Recibimos tu solicitud de crédito en CREDIBASE. Está en revisión; te avisamos por aquí en menos de 24 horas.');
            } else if (solAct && solAct.estado === 'rechazada') {
              enviarWhats(from, msgRechazo(solAct));
            }
            hecho(true);
          });
        });
      });
    });
  }

  var intervalo = null;
  function iniciar() {
    try { procesarAvisos(function () {}); } catch (e) { console.log('[CREDIBASE] ' + e.message); }
    if (!intervalo) {
      intervalo = setInterval(function () { try { procesarAvisos(function () {}); } catch (e) {} }, 5 * 60 * 1000);
      if (intervalo.unref) intervalo.unref();
    }
  }

  return { procesarAvisos: procesarAvisos, atenderCliente: atenderCliente, iniciar: iniciar, numeroBot: numeroBot, _mismoNumero: mismoNumero, _aWhats: aWhats };
}

module.exports = { crear: crear };
