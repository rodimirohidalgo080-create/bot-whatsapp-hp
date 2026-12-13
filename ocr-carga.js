'use strict';
/* Extracción del número de Loading List (carga) desde textos OCR.
 * El número va impreso grande junto al código de barras: #13151LD, #13615LD
 * o sin sufijo: #20870. No tiene dígito verificador, así que se exige el
 * MISMO número en al menos 2 pasadas independientes antes de aceptarlo. */

var SUFIJOS_LD = { LD: 1, LO: 1, L0: 1, '1D': 1, ID: 1, LP: 1, UD: 1 };

function normalizarCandidato(digitos, sufijo) {
  if (!digitos || digitos.length < 4 || digitos.length > 6) return null;
  if (digitos.length === 4 && sufijo) return null; /* improbable */
  if (/^20(2[0-9]|3[0-9])$/.test(digitos)) return null; /* años sueltos */
  var s = sufijo ? String(sufijo).toUpperCase() : '';
  if (s && SUFIJOS_LD[s]) return digitos + 'LD';
  if (s && !SUFIJOS_LD[s]) return null;
  return digitos; /* sin sufijo: #20870 */
}

/* Busca candidatos en UN texto. Devuelve lista de números normalizados. */
function candidatosEnTexto(texto) {
  var out = [];
  if (!texto) return out;
  var re = /#\s*(\d{4,6})\s*([A-Za-z0-9]{2})?\b/g;
  var m;
  while ((m = re.exec(texto)) !== null) {
    var n = normalizarCandidato(m[1], m[2]);
    if (n && out.indexOf(n) < 0) out.push(n);
  }
  /* Sin #: dígitos seguidos de LD pegado, muy típico del OCR */
  var re2 = /\b(\d{5,6})\s*(LD|LO|L0|1D|ID|LP|UD)\b/gi;
  while ((m = re2.exec(texto)) !== null) {
    var n2 = normalizarCandidato(m[1], m[2]);
    if (n2 && out.indexOf(n2) < 0) out.push(n2);
  }
  return out;
}

/* Tipo de carga según las palabras impresas en la lista:
 * FLOOR （散货） y/o PALLET （卡板）. OJO: TODAS las listas traen
 * «PALLET» en el encabezado de la tabla (la columna 板（PALLET）),
 * así que la palabra solo cuenta si sale en un renglón de
 * DESTINO o de sección: el que trae el código del destino
 * (SMF6, TCY2+MIT2, NC 27265…) o FRONT/REAR. */
function detectarTipo(textos) {
  var floor = false, pallet = false;
  textos.forEach(function (t) {
    String(t).split('\n').forEach(function (l) {
      var u = l.toUpperCase();
      var esDestino = /[A-Z]{2,5}\s?\+?\s?\d/.test(u) || /FRONT|REAR/.test(u);
      if (!esDestino) return;
      if (/FLOOR/.test(u)) floor = true;
      if (/PALLET/.test(u)) pallet = true;
    });
  });
  if (floor && pallet) return 'Mixta';
  if (floor) return 'Floor';
  if (pallet) return 'Pallet';
  return '';
}

/* Destino(s): tokens tipo SMF6, TCY2, MIT2, RDU2, NC 27265 cerca de
 * "DESTINATION" o sueltos en el encabezado. Conservador: solo del renglón
 * de DESTINATION de alguna pasada, o patrones con letras+dígitos claros. */
function detectarDestino(textos) {
  for (var i = 0; i < textos.length; i++) {
    var lineas = String(textos[i]).split('\n');
    for (var j = 0; j < lineas.length; j++) {
      if (/DESTINATION/i.test(lineas[j])) {
        var resto = lineas[j].replace(/.*DESTINATION\)?\s*:?\s*/i, '');
        var toks = resto.match(/[A-Z]{2,5}\s?\+?\s?\d{0,5}/g) || [];
        var limpios = [];
        toks.forEach(function (t) {
          var t2 = t.replace(/\s+/g, ' ').trim();
          if (/[A-Z]/.test(t2) && /\d/.test(t2) && limpios.indexOf(t2) < 0) limpios.push(t2);
        });
        if (limpios.length) return limpios.join('+').slice(0, 40);
      }
    }
  }
  return '';
}

/* Totales impresos: "36.5P 52.01CBM 20740.64LBS" (puede haber 2 en mixta) */
function detectarTotales(textos) {
  var vistos = [];
  var re = /(\d+(?:\.\d+)?)\s*P\s+(\d+(?:\.\d+)?)\s*CBM\s+([\d,]+(?:\.\d+)?)\s*LBS/gi;
  textos.forEach(function (t) {
    var m;
    var r = new RegExp(re.source, 'gi');
    while ((m = r.exec(String(t))) !== null) {
      var s = m[1] + 'P · ' + m[2] + ' CBM · ' + m[3] + ' LBS';
      if (vistos.indexOf(s) < 0) vistos.push(s);
    }
  });
  return vistos.slice(0, 2);
}

/* Función principal: recibe los textos de las pasadas de la ZONA de la
 * lista (recortes del encabezado) y exige corroboración ≥2 para el número.
 * La corroboración es por DÍGITOS: una pasada puede leer
 * «13151LD» y otra solo «13151» (el sufijo se pierde en el borde
 * del recorte) y aun así es el mismo número; si alguna lectura
 * trajo el LD, el número queda con LD.
 * Los textos completos sirven para tipo/destino/totales. */
function extraerCarga(textosZona, textosTodos) {
  var conteo = {};
  textosZona.forEach(function (t) {
    var vistosEnTexto = {};
    candidatosEnTexto(t).forEach(function (n) {
      var dig = n.replace(/LD$/, '');
      if (!vistosEnTexto[dig]) {
        vistosEnTexto[dig] = true;
        if (!conteo[dig]) conteo[dig] = { n: 0, conLD: false };
        conteo[dig].n++;
      }
      if (/LD$/.test(n)) conteo[dig].conLD = true;
    });
  });
  var numero = null, mejorN = 0, mejorLD = false;
  Object.keys(conteo).forEach(function (dig) {
    var c = conteo[dig];
    if (c.n < 2) return;
    if (c.n > mejorN || (c.n === mejorN && c.conLD && !mejorLD)) {
      numero = dig + (c.conLD ? 'LD' : '');
      mejorN = c.n; mejorLD = c.conLD;
    }
  });
  if (!numero) return null;
  var base = textosTodos && textosTodos.length ? textosTodos : textosZona;
  return {
    numero: numero,
    tipo: detectarTipo(base),
    destino: detectarDestino(base),
    totales: detectarTotales(base)
  };
}

/* Número de carga escrito en texto por el lumper: "13151LD", "#20870" */
function extraerCargaTexto(texto) {
  if (!texto) return null;
  var t = String(texto).trim();
  var m = t.match(/^#?\s*(\d{4,6})\s*(LD|LO|L0|1D|ID|LP|UD)?$/i);
  if (!m) return null;
  return normalizarCandidato(m[1], m[2]);
}

module.exports = {
  extraerCarga: extraerCarga,
  extraerCargaTexto: extraerCargaTexto,
  candidatosEnTexto: candidatosEnTexto,
  detectarTipo: detectarTipo,
  detectarDestino: detectarDestino,
  detectarTotales: detectarTotales
};
