/* ============================================================
   Lectura del número de contenedor desde el texto del OCR.
   ------------------------------------------------------------
   Estrategia (estricta, sin inventar números):
   1. Por TOKENS: código de 4 letras + serie de 6 dígitos +
      dígito verificador suelto (así viene pintado en la puerta).
   2. Token completo de 11 caracteres (4 letras + 7 dígitos).
   3. Token de 10 (4 letras + 6 dígitos): se calcula el dígito
      verificador (solo si las letras se leyeron limpias).
   4. Barrido tolerante sobre todo el texto.
   En 1, 2 y 4 el candidato SOLO se acepta si el dígito
   verificador ISO 6346 cuadra; si las letras salieron con
   errores típicos de OCR (Z↔I, C↔S, O↔0…), se prueban las
   sustituciones y se acepta únicamente si UNA combinación
   valida. Si nada valida → null (el bot pide el número).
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
  '6': { 'G': 1 }, '4': { 'A': 2 }, 'R': { 'R': 0, 'B': 2 }
};

/* Dada la lectura de las 4 letras y los 7 dígitos, busca la
   combinación de letras cuyo dígito verificador cuadre y que
   MENOR costo de confusión tenga. Empate → null (estricto). */
function resolverLetras(letrasLeidas, digitos7) {
  var listas = [], costos = [];
  for (var i = 0; i < 4; i++) {
    var mapa = COSTO[letrasLeidas[i]] || {};
    if (!(letrasLeidas[i] in mapa)) mapa[letrasLeidas[i]] = 0;
    listas.push(Object.keys(mapa));
    costos.push(mapa);
  }
  var combos = listas[0].length * listas[1].length * listas[2].length * listas[3].length;
  if (combos > 4096) return null;
  var mejor = null, mejorCosto = 1e9, empate = false;
  for (var a = 0; a < listas[0].length; a++)
    for (var b = 0; b < listas[1].length; b++)
      for (var c = 0; c < listas[2].length; c++)
        for (var d = 0; d < listas[3].length; d++) {
          var letras = listas[0][a] + listas[1][b] + listas[2][c] + listas[3][d];
          var cand = letras + digitos7;
          if (!digitoOK(cand)) continue;
          var costo = costos[0][listas[0][a]] + costos[1][listas[1][b]] + costos[2][listas[2][c]] + costos[3][listas[3][d]];
          if (costo < mejorCosto) { mejor = cand; mejorCosto = costo; empate = false; }
          else if (costo === mejorCosto && cand !== mejor) { empate = true; }
        }
  return (mejor && !empate) ? mejor : null;
}

function extraerNumeroDeTextoOCR(texto) {
  var tokens = String(texto || '').toUpperCase().split(/[^A-Z0-9]+/).filter(function (t) { return t.length > 0; });
  var i, t;

  /* 1) Tokens: LLLL + DDDDDD + D (dígito verificador suelto)
        o LLLL + DDDDDDD (serie y verificador en un solo token) */
  for (i = 0; i < tokens.length; i++) {
    t = tokens[i];
    if (!/^[A-Z0-9]{4}$/.test(t) || i + 1 >= tokens.length) continue;
    if (/^[0-9]{7}$/.test(tokens[i + 1])) {
      var r1b = resolverLetras(t, tokens[i + 1]);
      if (r1b) return r1b;
    }
    if (/^[0-9]{6}$/.test(tokens[i + 1])) {
      var digitos = tokens[i + 1];
      var haySuelto = i + 2 < tokens.length && /^[0-9]$/.test(tokens[i + 2]);
      if (haySuelto) {
        var r1 = resolverLetras(t, digitos + tokens[i + 2]);
        if (r1) return r1;
        /* El dígito SÍ se leyó pero las letras quedaron ambiguas:
           NO inventar otro dígito; seguir buscando (o pedirlo). */
      } else if (/^[A-Z]{4}$/.test(t)) {
        /* Sin dígito suelto: solo si las letras son limpias se calcula */
        var diez = t + digitos;
        var dv = digitoEsperado(diez);
        if (dv >= 0) return diez + String(dv);
      }
    }
  }

  /* 2) Token de 11 o más que EMPIEZA con el número
        (4 alfanuméricos + 7 dígitos al inicio del token) */
  for (i = 0; i < tokens.length; i++) {
    t = tokens[i];
    if (t.length >= 11 && /^[0-9]{7}$/.test(t.substr(4, 7))) {
      var r2 = resolverLetras(t.substr(0, 4), t.substr(4, 7));
      if (r2) return r2;
    }
    /* 3) Token de 10 con letras limpias: se completa el dígito */
    if (/^[A-Z]{4}[0-9]{6}$/.test(t)) {
      var dv3 = digitoEsperado(t);
      if (dv3 >= 0) return t + String(dv3);
    }
  }

  /* 4) Barrido tolerante, SOLO desde inicios de token
        (evita falsos positivos con los números vecinos) */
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
    if (bien && digitoOK(cand)) return cand;
  }
  return null;
}

module.exports = { extraerNumeroDeTextoOCR: extraerNumeroDeTextoOCR, digitoOK: digitoOK };
