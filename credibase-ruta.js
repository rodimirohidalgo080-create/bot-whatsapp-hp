/* ============================================================
   credibase-ruta.js — Ruta exclusiva de CREDIBASE
   Pedido por Rodimiro el 2026-12-19: un SEGUNDO número de
   Twilio dedicado SOLO a CREDIBASE. Los mensajes que llegan
   por ese número entran por la ruta POST /webhook-credibase
   de server.js y pasan ÚNICAMENTE por los módulos de
   CREDIBASE: primero los avisos (atenderCliente) y después
   la solicitud de crédito (atender). NUNCA tocan los flujos
   de H&P: nada de contenedores, vacíos, registro de nombres,
   pagos de Alfredo ni comandos del dueño — este módulo ni
   siquiera recibe esos flujos, así que no hay forma de que
   un mensaje de esta ruta caiga en H&P.
   ============================================================ */
'use strict';

function crear(deps) {
  var avisos = deps.avisos;
  var solicitud = deps.solicitud;

  /* atender(form, fin): fin(true) si algún módulo de CREDIBASE
     se quedó con el mensaje; fin(false) si ninguno aplicó
     (el mensaje simplemente se ignora: no hay flujo de H&P
     detrás de esta ruta). */
  function atender(form, fin) {
    fin = fin || function () {};
    var from = (form && form.From) || '';
    if (!from) { fin(false); return; }
    try {
      avisos.atenderCliente(form, function (esCliente) {
        if (esCliente) { fin(true); return; }
        try {
          solicitud.atender(form, function (manejado) { fin(!!manejado); });
        } catch (e) {
          console.log('[CREDIBASE ruta] Error en solicitud: ' + e.message);
          fin(false);
        }
      });
    } catch (e) {
      console.log('[CREDIBASE ruta] Error en avisos: ' + e.message);
      fin(false);
    }
  }

  return { atender: atender };
}

module.exports = { crear: crear };
