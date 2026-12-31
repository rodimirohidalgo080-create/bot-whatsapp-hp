/* Rescate de fotos pendientes SOLO de la misma tanda.
   Arreglo 2026-12-30: antes registrarConNumero() rescataba todas
   las fotos pendientes del remitente de 12 horas y las pegaba al
   primer número leído (13850LD y 13866LD terminaron dentro de
   13870LD). Ahora: solo se rescata el grupo más reciente si su
   foto más nueva llegó hace <=15 min y entre foto y foto del
   grupo no hay huecos >15 min. Lo viejo queda estacionado. */
'use strict';

var TANDA_MS = 15 * 60 * 1000;

function normalizar(n) {
  return String(n || '').toUpperCase().replace(/[\s\-]+/g, '');
}

/* entradas: [{pid, ts, ...}] -> subgrupo de la misma tanda,
   ordenado de vieja a nueva. [] si la más nueva ya es vieja. */
function seleccionarTanda(entradas, ahora) {
  var lista = (entradas || []).filter(function (e) { return e && e.ts; })
    .slice().sort(function (a, b) { return a.ts - b.ts; });
  if (!lista.length) return [];
  var i = lista.length - 1;
  if (ahora - lista[i].ts > TANDA_MS) return [];
  var inicio = i;
  while (inicio > 0 && (lista[inicio].ts - lista[inicio - 1].ts) <= TANDA_MS) inicio--;
  return lista.slice(inicio);
}

/* Número que el OCR sacó de una foto (contenedor o carga), o '' */
function numeroDeOCR(res) {
  if (!res) return '';
  if (res.numero) return normalizar(res.numero);
  if (res.carga && res.carga.numero) return normalizar(res.carga.numero);
  return '';
}

/* Una foto pendiente solo se rescata si NO trae número o trae
   exactamente el número que se está registrando. */
function puedeRescatar(resOCR, numeroDestino) {
  var n = numeroDeOCR(resOCR);
  return !n || n === normalizar(numeroDestino);
}

module.exports = {
  TANDA_MS: TANDA_MS,
  normalizar: normalizar,
  seleccionarTanda: seleccionarTanda,
  numeroDeOCR: numeroDeOCR,
  puedeRescatar: puedeRescatar
};
