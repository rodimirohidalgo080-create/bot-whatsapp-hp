/* ============================================================
   credibase-notificaciones.js — Avisos a los DUEÑOS de CREDIBASE
   Pedido por Rodimiro el 2026-12-19: el bot debe avisar a
   Alfredo (y a Rodimiro) de TODO lo que pasa en CREDIBASE:
   solicitudes nuevas, aprobaciones/rechazos, solicitudes de
   préstamo de clientes y pagos registrados.
   Ampliación (2026-12-19): también avisa cuando un OPERADOR
   aprueba un crédito (préstamo nuevo cuyo creadoPor es una
   cuenta con rol 'operador' en /config/usuarios). Si el
   préstamo lo creó un dueño, no se avisa por esta vía.
   Ampliación (2026-12-19): también avisa cuando un CLIENTE
   reporta un pago en efectivo pendiente de confirmar
   (clave nueva en /reportesPago con estado 'pendiente'),
   para que los dueños entren a confirmarlo.
   - Lee SOLO la base de CREDIBASE (proyecto aparte); no toca
     ningún flujo de H&P.
   - Destinatarios: /config/avisos de la base CREDIBASE
     {rody: "whatsapp:+1...", alfredo: "whatsapp:+52..."}.
     Se lee en cada ciclo; se manda a los que estén.
   - Los mensajes salen DESDE el número de CREDIBASE vía
     deps.enviarRespuestaCB (enviarRespuestaCredibase de
     server.js, que usa el número de /config/bot).
   - Anti-duplicados: el último estado visto se guarda en
     /avisosEstado de la misma base. La PRIMERA corrida de la
     historia solo registra la línea base, sin mandar nada.
   - Revisa al arrancar y cada 5 minutos. Todo va con
     try/catch: un error aquí nunca tumba el bot.
   ============================================================ */
'use strict';

var CB_BASE = 'https://sistema-de-prestamos-ae72b-default-rtdb.firebaseio.com';
var CB_KEY = 'AIzaSyC9i7tSIjeqAC1GY-ImYyqTqYP5BTkkolg';

function dinero(n) {
  var v = Math.round((Number(n) || 0) * 100) / 100;
  return '$' + v.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
}
function montoMoneda(monto, moneda) {
  return dinero(monto) + (moneda ? ' ' + moneda : '');
}
function aDestinatario(v) {
  if (typeof v !== 'string') return null;
  var limpio = v.replace(/\s+/g, '');
  if (limpio && limpio.indexOf('whatsapp:') !== 0 && limpio.charAt(0) === '+') limpio = 'whatsapp:' + limpio;
  return /^whatsapp:\+\d{7,15}$/.test(limpio) ? limpio : null;
}

function crear(deps) {
  deps = deps || {};
  var peticion = deps.peticion;
  var enviarCB = typeof deps.enviarRespuestaCB === 'function' ? deps.enviarRespuestaCB : function (to, texto) {
    console.log('[CREDIBASE-NOTIF sin sender] Para ' + to + ': ' + texto);
  };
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

  function nombreDe(personas, personaId) {
    var p = personas && personaId ? personas[personaId] : null;
    return (p && p.nombre) || 'un cliente';
  }
  function normNombre(s) {
    return String(s == null ? '' : s).trim().toLowerCase();
  }

  /* Arma el estado completo a partir de los datos actuales. */
  function construirEstado(sols, sps, prestamos, reportes) {
    var est = { solicitudes: {}, solicitudesPrestamo: {}, pagos: {}, prestamos: {}, reportesPago: {} };
    Object.keys(sols || {}).forEach(function (id) { est.solicitudes[id] = (sols[id] && sols[id].estado) || ''; });
    Object.keys(sps || {}).forEach(function (id) { est.solicitudesPrestamo[id] = (sps[id] && sps[id].estado) || ''; });
    Object.keys(reportes || {}).forEach(function (id) { est.reportesPago[id] = true; });
    Object.keys(prestamos || {}).forEach(function (pid) {
      est.prestamos[pid] = true;
      var pagos = (prestamos[pid] && prestamos[pid].pagos) || {};
      Object.keys(pagos).forEach(function (pgid) { est.pagos[pid + '_' + pgid] = true; });
    });
    return est;
  }

  /* Un ciclo de revisión. fin(nMensajesEnviados). */
  function revisar(fin) {
    fin = fin || function () {};
    try {
      cbFb('GET', '/avisosEstado', null, function (e0, s0, previo) {
        if (e0) { console.log('[CREDIBASE-NOTIF] Error leyendo estado: ' + e0.message); fin(0); return; }
        cbFb('GET', '/solicitudes', null, function (e1, s1, sols) {
          sols = (!e1 && sols) || {};
          cbFb('GET', '/solicitudesPrestamo', null, function (e2, s2, sps) {
            sps = (!e2 && sps) || {};
            cbFb('GET', '/prestamos', null, function (e3, s3, prestamos) {
              prestamos = (!e3 && prestamos) || {};
              cbFb('GET', '/personas', null, function (e4, s4, personas) {
                personas = (!e4 && personas) || {};
              cbFb('GET', '/reportesPago', null, function (eR, sR, reportes) {
                reportes = (!eR && reportes) || {};
               cbFb('GET', '/config/usuarios', null, function (eU, sU, usuarios) {
                usuarios = (!eU && usuarios) || {};
                try {
                  var nuevoEstado = construirEstado(sols, sps, prestamos, reportes);
                  /* Primera corrida de la historia: solo línea base. */
                  if (!previo || !Object.keys(previo).length) {
                    cbFb('PATCH', '/avisosEstado', nuevoEstado, function () { fin(0); });
                    return;
                  }
                  var antesSol = previo.solicitudes || {};
                  var antesSP = previo.solicitudesPrestamo || {};
                  var antesPagos = previo.pagos || {};
                  var textos = [];

                  /* a) Solicitudes de crédito */
                  Object.keys(sols).forEach(function (id) {
                    var x = sols[id] || {};
                    var antes = antesSol[id];
                    if (antes === undefined) {
                      if (x.estado === 'pendiente') {
                        textos.push('📋 Nueva solicitud de crédito en CREDIBASE: ' + (x.nombre || 'un cliente') + ' pide ' + montoMoneda(x.montoSolicitado, x.monedaSolicitada) + '. Está en Solicitudes para revisarla.');
                      }
                    } else if (antes !== x.estado) {
                      if (x.estado === 'aprobada') textos.push('✅ Solicitud de ' + (x.nombre || 'un cliente') + ' APROBADA en CREDIBASE.');
                      else if (x.estado === 'rechazada') textos.push('❌ Solicitud de ' + (x.nombre || 'un cliente') + ' RECHAZADA en CREDIBASE.');
                    }
                  });

                  /* b) Solicitudes de préstamo (nuevo / renovación / refinanciamiento) */
                  Object.keys(sps).forEach(function (id) {
                    var x = sps[id] || {};
                    if (antesSP[id] === undefined && x.estado === 'pendiente') {
                      textos.push('🔁 Solicitud de ' + (x.tipo || 'nuevo') + ' en CREDIBASE: ' + nombreDe(personas, x.personaId) + ' pide ' + montoMoneda(x.monto, x.moneda) + '.');
                    }
                  });

                  /* c) Pagos nuevos en cualquier préstamo */
                  Object.keys(prestamos).forEach(function (pid) {
                    var pr = prestamos[pid] || {};
                    var pagos = pr.pagos || {};
                    Object.keys(pagos).forEach(function (pgid) {
                      if (!antesPagos[pid + '_' + pgid]) {
                        var pg = pagos[pgid] || {};
                        textos.push('💰 Pago registrado en CREDIBASE: ' + dinero(pg.monto) + ' de ' + nombreDe(personas, pr.personaId) + ' (método: ' + (pg.metodo || '—') + ').');
                      }
                    });
                  });

                  /* d) Préstamos NUEVOS aprobados por un OPERADOR → aviso a los dueños.
                     El rol se cruza por nombre contra /config/usuarios: si el
                     creadoPor coincide con un dueño, no se avisa; si coincide con
                     un operador — o no coincide con ningún dueño — se avisa como
                     aprobación de operador. Si el estado previo no traía la lista
                     de préstamos (estado de la versión anterior), esta corrida
                     solo la registra como línea base, sin avisar. */
                  var antesPrestamos = previo.prestamos || null;
                  if (antesPrestamos) {
                    var nombresDuenos = {};
                    Object.keys(usuarios).forEach(function (k) {
                      var u = usuarios[k] || {};
                      if ((u.rol || 'dueno') === 'operador') return;
                      [u.nombre, u.usuario].forEach(function (c) {
                        var n = normNombre(c);
                        if (n) nombresDuenos[n] = true;
                      });
                    });
                    Object.keys(prestamos).forEach(function (pid) {
                      if (antesPrestamos[pid]) return;
                      var pr = prestamos[pid] || {};
                      var quien = String(pr.creadoPor || '').trim();
                      if (!quien) return;
                      if (nombresDuenos[normNombre(quien)]) return; /* lo creó un dueño */
                      var detallePagos = pr.numPagos ? (', ' + pr.numPagos + ' pagos' + (pr.frecuencia ? ' ' + pr.frecuencia : '')) : '';
                      textos.push('🟢 Crédito aprobado por el operador ' + quien + ': cliente ' + nombreDe(personas, pr.personaId) + ', ' + montoMoneda(pr.monto, pr.moneda) + ', total a devolver ' + dinero(pr.totalDevolver) + detallePagos + '.');
                    });
                  }

                  /* e) Reportes de pago en efectivo de CLIENTES pendientes de
                     confirmar (portal de clientes → /reportesPago). Solo
                     avisan las claves NUEVAS con estado 'pendiente': un
                     reporte que ya nació 'confirmado' o 'rechazado' no
                     avisa. Si el estado previo no traía reportesPago
                     (versión anterior del módulo), esta corrida solo lo
                     registra como línea base, sin avisar. */
                  var antesReportes = previo.reportesPago || null;
                  if (antesReportes) {
                    Object.keys(reportes).forEach(function (id) {
                      if (antesReportes[id]) return;
                      var rp = reportes[id] || {};
                      if (rp.estado !== 'pendiente') return;
                      textos.push('💵 Pago en efectivo por confirmar: ' + nombreDe(personas, rp.personaId) + ' reportó ' + montoMoneda(rp.monto, rp.moneda) + ' de su crédito. Entra a CREDIBASE para confirmarlo.');
                    });
                  }

                  /* Destinatarios de ESTE ciclo */
                  cbFb('GET', '/config/avisos', null, function (e5, s5, cfg) {
                    var destinos = [];
                    if (!e5 && cfg) {
                      Object.keys(cfg).forEach(function (k) {
                        var d = aDestinatario(cfg[k]);
                        if (d && destinos.indexOf(d) < 0) destinos.push(d);
                      });
                    }
                    var enviados = 0;
                    textos.forEach(function (texto) {
                      destinos.forEach(function (to) {
                        try { enviarCB(to, texto); enviados++; }
                        catch (errEnvio) { console.log('[CREDIBASE-NOTIF] Error enviando a ' + to + ': ' + errEnvio.message); }
                      });
                    });
                    cbFb('PATCH', '/avisosEstado', nuevoEstado, function () { fin(enviados); });
                  });
                } catch (errCiclo) {
                  console.log('[CREDIBASE-NOTIF] Error en el ciclo: ' + errCiclo.message);
                  fin(0);
                }
               });
              });
              });
            });
          });
        });
      });
    } catch (err) {
      console.log('[CREDIBASE-NOTIF] Error: ' + err.message);
      fin(0);
    }
  }

  var intervalo = null;
  function iniciar() {
    try { revisar(function () {}); } catch (e) { console.log('[CREDIBASE-NOTIF] ' + e.message); }
    if (!intervalo) {
      intervalo = setInterval(function () { try { revisar(function () {}); } catch (e) {} }, 5 * 60 * 1000);
      if (intervalo.unref) intervalo.unref();
    }
  }

  return { revisar: revisar, iniciar: iniciar, _aDestinatario: aDestinatario };
}

module.exports = { crear: crear };
