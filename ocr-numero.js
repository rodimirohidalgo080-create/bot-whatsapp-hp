/* ============================================================
   Lectura del número de contenedor desde el texto del OCR.
   ------------------------------------------------------------
   El inicio de 4 letras es el código de la NAVIERA dueña
   (código BIC): ZCSU = ZIM, MSKU = Maersk, JXLU = Jindo, etc.
   Ese dato se usa como ancla de validación.

   Niveles de aceptación (del más confiable al último recurso):
   A  Prefijo CONOCIDO + dígito verificador ISO 6346 que cuadra
      (leído en la foto, o recalculado si el dígito no se leyó
      pero el prefijo es conocido y la serie de 6 dígitos sí).
   B  Prefijo desconocido, pero el dígito verificador impreso
      cuadra y la corrección de letras es única y de bajo costo.
   C  Letras limpias desconocidas, sin dígito impreso legible:
      se calcula el dígito (último recurso).

   Si el dígito SÍ se leyó y no cuadra con ninguna corrección
   razonable → se rechaza (nada de inventar números).
   ============================================================ */

'use strict';

var VAL = { A: 10, B: 12, C: 13, D: 14, E: 15, F: 16, G: 17, H: 18, I: 19, J: 20, K: 21, L: 23, M: 24, N: 25, O: 26, P: 27, Q: 28, R: 29, S: 30, T: 31, U: 32, V: 34, W: 35, X: 36, Y: 37, Z: 38 };

function digitoEsperado(diez) {
  var suma = 0;
  for (var i = 0; i < 10; i++) {
    var ch = diez[i];
    var v = i < 4 ? VAL[ch] : parseInt(ch, 10);
    if (v === undefined || isNaN(v)) return -1;
    suma += v * Math.pow(2, i);
  }
  var resto = suma % 11;
  return resto === 10 ? 0 : resto;
}

function digitoOK(num) {
  return /^[A-Z]{4}[0-9]{7}$/.test(num) && digitoEsperado(num.substr(0, 10)) === parseInt(num[10], 10);
}

/* Códigos de naviera/arrendador conocidos (BIC) + los vistos en el almacén.
   SOLO códigos reales: un código inventado puede quedar a una
   letra de una lectura y robarle el lugar al verdadero. */
var PREFIJOS = {};
[
  'MSKU', 'MAEU', 'MSCU', 'MEDU', 'ZCSU', 'JXLU', 'MATU', 'CAAU', 'MIEU', 'MRSU',
  'MSNU', 'TGBU', 'UETU', 'CMAU', 'CSNU', 'COSU', 'EGLV', 'EGHU', 'EMCU', 'HLCU',
  'ONEY', 'OOLU', 'YMLU', 'HDMU', 'HMMU', 'WHLU', 'SUDU', 'TCLU', 'TEXU', 'TRHU',
  'FCIU', 'BEAU', 'GESU', 'SEGU', 'TCNU', 'CRXU', 'CAIU'
].forEach(function (p) { PREFIJOS[p] = true; });

function esConocido(p) { return !!PREFIJOS[p]; }

/* Alternativas por confusiones típicas del OCR en la zona de
   letras, con COSTO según qué tan común es la confusión
   (Z leída como I es muy común; C leída como G, menos). */
var COSTO = {
  'I': { 'I': 0, 'Z': 1, 'L': 2, 'T': 2, 'J': 3 }, 'Z': { 'Z': 0, 'I': 1 },
  'S': { 'S': 0, 'C': 1 }, 'C': { 'C': 0, 'S': 1, 'G': 2, 'O': 2 },
  'O': { 'O': 0, 'C': 2, 'Q': 2, 'D': 2 }, '0': { 'O': 1, 'C': 2, 'Q': 3, 'D': 3, 'Z': 2 },
  'G': { 'G': 0, 'C': 2, 'S': 2 }, 'U': { 'U': 0, 'V': 2, 'O': 3 },
  'B': { 'B': 0, 'R': 2 }, '8': { 'B': 1 }, '5': { 'S': 1 }, '2': { 'Z': 1 },
  'Q': { 'Q': 0, 'O': 1, 'C': 2 }, 'D': { 'D': 0, 'O': 2, 'Q': 2 },
  'V': { 'V': 0, 'U': 1 }, 'L': { 'L': 0, 'I': 1 }, 'T': { 'T': 0, 'I': 2, 'Z': 3 },
  'J': { 'J': 0, 'I': 2 }, '1': { 'I': 1, 'L': 2, 'Z': 2 },
  '6': { 'G': 1 }, '4': { 'A': 2 }, 'R': { 'R': 0, 'B': 2 },
  'Y': { 'Y': 0, 'X': 2 }, 'X': { 'X': 0, 'Y': 2 }
};

/* El prefijo conocido más parecido a lo leído, medido por COSTO
   de confusión (no por distancia simple): ej. JYLU → JXLU
   (la Y es una X mal leída, costo 2). Devuelve el prefijo si es
   el único con el costo mínimo y ese costo es ≤ 3; si no, null. */
function prefijoCercanoPorCosto(letras) {
  if (!/^[A-Z]{4}$/.test(letras)) return null;
  var mejor = null, mejorCosto = 1e9, empate = false;
  for (var p in PREFIJOS) {
    var costo = 0, posible = true;
    for (var i = 0; i < 4; i++) {
      if (letras[i] === p[i]) continue;
      var mapa = COSTO[letras[i]] || {};
      if (mapa[p[i]] === undefined) { posible = false; break; }
      costo += mapa[p[i]];
    }
    if (!posible || costo > 3) continue;
    if (costo < mejorCosto) { mejor = p; mejorCosto = costo; empate = false; }
    else if (costo === mejorCosto && p !== mejor) { empate = true; }
  }
  return (mejor && !empate) ? mejor : null;
}

/* Dada la lectura de las 4 letras y los 7 dígitos (con el
   verificador impreso), busca la combinación de letras cuyo
   dígito cuadre y que MENOR costo de confusión tenga.
   Devuelve {numero, costo, conocido} o null si hay empate. */
function resolverLetras(letrasLeidas, digitos7) {
  var listas = [], costos = [];
  for (var i = 0; i < 4; i++) {
    var mapa = {};
    var base = COSTO[letrasLeidas[i]] || {};
    for (var k in base) mapa[k] = base[k];
    if (!(letrasLeidas[i] in mapa)) mapa[letrasLeidas[i]] = 0;
    listas.push(Object.keys(mapa));
    costos.push(mapa);
  }
  var combos = listas[0].length * listas[1].length * listas[2].length * listas[3].length;
  if (combos > 4096) return null;
  /* Se elige por separado el mejor candidato de prefijo CONOCIDO
     y el mejor de prefijo desconocido; el conocido manda. */
  var mejorCon = null, costoCon = 1e9, empateCon = false;
  var mejorDes = null, costoDes = 1e9, empateDes = false;
  for (var a = 0; a < listas[0].length; a++)
    for (var b = 0; b < listas[1].length; b++)
      for (var c = 0; c < listas[2].length; c++)
        for (var d = 0; d < listas[3].length; d++) {
          var letras = listas[0][a] + listas[1][b] + listas[2][c] + listas[3][d];
          var cand = letras + digitos7;
          if (!digitoOK(cand)) continue;
          var costo = costos[0][listas[0][a]] + costos[1][listas[1][b]] + costos[2][listas[2][c]] + costos[3][listas[3][d]];
          if (esConocido(letras)) {
            if (costo < costoCon) { mejorCon = cand; costoCon = costo; empateCon = false; }
            else if (costo === costoCon && cand !== mejorCon) { empateCon = true; }
          } else {
            if (costo < costoDes) { mejorDes = cand; costoDes = costo; empateDes = false; }
            else if (costo === costoDes && cand !== mejorDes) { empateDes = true; }
          }
        }
  if (mejorCon && !empateCon) return { numero: mejorCon, costo: costoCon, conocido: true };
  if (mejorDes && !empateDes) return { numero: mejorDes, costo: costoDes, conocido: false };
  return null;
}

function extraerNumeroDeTextoOCR(texto) {
  var r = extraerConNivel(texto);
  return r ? r.numero : null;
}

function extraerConNivel(texto) {
  var tokens = String(texto || '').toUpperCase().split(/[^A-Z0-9]+/).filter(function (t) { return t.length > 0; });
  var i, t;
  var hallazgos = []; /* {letras, serie6, suelto|null} */

  for (i = 0; i < tokens.length; i++) {
    t = tokens[i];
    /* LLLL + DDDDDDD (serie+verificador en un token) */
    if (/^[A-Z0-9]{4}$/.test(t) && i + 1 < tokens.length && /^[0-9]{7}$/.test(tokens[i + 1])) {
      hallazgos.push({ letras: t, serie6: tokens[i + 1].substr(0, 6), suelto: tokens[i + 1][6] });
    }
    /* LLLL + DDDDDD (+ D suelto) */
    if (/^[A-Z0-9]{4}$/.test(t) && i + 1 < tokens.length && /^[0-9]{6}$/.test(tokens[i + 1])) {
      var suelto = (i + 2 < tokens.length && /^[0-9]$/.test(tokens[i + 2])) ? tokens[i + 2] : null;
      hallazgos.push({ letras: t, serie6: tokens[i + 1], suelto: suelto });
    }
    /* Token de 11+ que empieza con el número */
    if (t.length >= 11 && /^[0-9]{7}$/.test(t.substr(4, 7))) {
      hallazgos.push({ letras: t.substr(0, 4), serie6: t.substr(4, 6), suelto: t[10] });
    }
    /* Token de 10 (sin verificador) */
    if (/^[A-Z0-9]{4}[0-9]{6}$/.test(t)) {
      hallazgos.push({ letras: t.substr(0, 4), serie6: t.substr(4), suelto: null });
    }
  }

  var nivelA = null, nivelB = null, nivelC = null;

  hallazgos.forEach(function (h) {
    if (h.suelto !== null) {
      var r = resolverLetras(h.letras, h.serie6 + h.suelto);
      if (r && r.conocido) { if (!nivelA) nivelA = r.numero; return; }
      /* El dígito suelto a veces se lee mal (el 0 en su cajita se
         ve como 1): si las letras leídas son EXACTAS de una
         naviera conocida y la serie está completa, manda el
         prefijo + la serie y el dígito se recalcula. */
      if (/^[A-Z]{4}$/.test(h.letras) && esConocido(h.letras)) {
        var dvx = digitoEsperado(h.letras + h.serie6);
        if (dvx >= 0) { if (!nivelA) nivelA = h.letras + h.serie6 + String(dvx); return; }
      }
      if (r && !nivelB) nivelB = r.numero;
      return;
    }
    /* Sin dígito impreso legible */
    if (/^[A-Z]{4}$/.test(h.letras)) {
      if (esConocido(h.letras)) {
        var dv = digitoEsperado(h.letras + h.serie6);
        if (dv >= 0 && !nivelA) nivelA = h.letras + h.serie6 + String(dv);
        return;
      }
      var cercano = prefijoCercanoPorCosto(h.letras);
      if (cercano) {
        var dv2 = digitoEsperado(cercano + h.serie6);
        if (dv2 >= 0 && !nivelA) nivelA = cercano + h.serie6 + String(dv2);
        return;
      }
      var dv3 = digitoEsperado(h.letras + h.serie6);
      if (dv3 >= 0 && !nivelC) nivelC = h.letras + h.serie6 + String(dv3);
    } else {
      /* Letras con dígitos mezclados: intentar el prefijo
         conocido más cercano usando solo las letras leídas */
      var soloLetras = h.letras.replace(/[^A-Z]/g, '');
      var cercano2 = soloLetras.length === 4 ? prefijoCercanoPorCosto(soloLetras) : null;
      if (cercano2) {
        var dv4 = digitoEsperado(cercano2 + h.serie6);
        if (dv4 >= 0 && !nivelA) nivelA = cercano2 + h.serie6 + String(dv4);
      }
    }
  });

  if (nivelA) return { numero: nivelA, nivel: 'A' };
  if (nivelB) return { numero: nivelB, nivel: 'B' };

  /* Barrido tolerante (último recurso con dígito impreso válido),
     solo desde inicios de token */
  var limpio = '', inicios = [];
  for (i = 0; i < tokens.length; i++) { inicios.push(limpio.length); limpio += tokens[i]; }
  var LMAP = { '0': 'O', '1': 'I', '5': 'S', '8': 'B', '2': 'Z' };
  var DMAP = { 'O': '0', 'I': '1', 'L': '1', 'S': '5', 'B': '8', 'Z': '2', 'G': '6', 'Q': '0' };
  for (var ii = 0; ii < inicios.length; ii++) {
    i = inicios[ii];
    if (i + 11 > limpio.length) continue;
    var sub = limpio.substr(i, 11), cand = '', bien = true;
    for (var j = 0; j < 11; j++) {
      var ch = sub[j];
      if (j < 4) {
        if (/[0-9]/.test(ch)) { if (LMAP[ch]) cand += LMAP[ch]; else { bien = false; break; } }
        else cand += ch;
      } else {
        if (/[A-Z]/.test(ch)) { if (DMAP[ch]) cand += DMAP[ch]; else { bien = false; break; } }
        else cand += ch;
      }
    }
    if (bien && digitoOK(cand)) return { numero: cand, nivel: esConocido(cand.substr(0, 4)) ? 'A' : 'B' };
  }
  if (nivelC) return { numero: nivelC, nivel: 'C' };
  return null;
}

module.exports = { extraerNumeroDeTextoOCR: extraerNumeroDeTextoOCR, extraerConNivel: extraerConNivel, digitoOK: digitoOK };
