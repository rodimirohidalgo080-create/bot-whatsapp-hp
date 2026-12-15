/* ============================================================
   Lector de números de contenedor APILADOS EN COLUMNA VERTICAL.
   ------------------------------------------------------------
   En muchas puertas el número va pintado carácter por carácter,
   uno debajo de otro (glifos DERECHOS, no girados): las pasadas
   normales y las de la foto girada ±90° no lo leen, porque al
   girar la imagen los glifos quedan de lado.

   Enfoque (sin PSM 11, que degrada el worker compartido):
   1. Umbral adaptativo (las dos polaridades: tinta oscura sobre
      fondo claro y pintura clara sobre puerta oscura) y
      componentes conexos sobre la foto reducida.
   2. Se busca la CADENA de ~11 componentes de tamaño parecido,
      alineados en vertical con paso regular: esa es la tira.
   3. Cada glifo se lee con TRES evidencias: OCR por celda
      (PSM 10/8 sobre la máscara de tinta, la binarizada Otsu y
      la de grises) y COTEJO POR PLANTILLAS (la máscara del glifo
      contra plantillas sans bold: hay glifos que tesseract lee
      mal siempre — el «7» de esta fuente lo lee «1» — y la
      plantilla los rescata). Si falta un glifo en la cadena
      (despintado), su celda se recorta de la RETÍCULA que
      estiman los demás (regresión).
   4. Los candidatos por posición (votos OCR + plantillas +
      confusiones típicas) se resuelven contra ISO 6346: gana la
      combinación ÚNICA de menor costo cuyo prefijo sea BIC
      conocido y cuyo dígito verificador cuadre con el impreso.
      Sin validación, nada.
   ============================================================ */

'use strict';

var ocrNumero = require('./ocr-numero');
var esConocido = ocrNumero.esConocido;
var VAL = ocrNumero.valorISO;
var plantillasMod = require('./ocr-plantillas');
var PLANTILLAS = plantillasMod.PLANTILLAS;
var GRID_W = plantillasMod.ANCHO, GRID_H = plantillasMod.ALTO;

/* ---------------- análisis de imagen ---------------- */

function grisDe(img) {
  var W = img.width, H = img.height, d = img.bitmap.data;
  var g = new Float32Array(W * H);
  for (var i = 0, j = 0; i < g.length; i++, j += 4) {
    g[i] = 0.299 * d[j] + 0.587 * d[j + 1] + 0.114 * d[j + 2];
  }
  return { g: g, W: W, H: H };
}

/* Umbral adaptativo con imagen integral: la tinta es lo que se
   aparta del fondo LOCAL (la puerta tiene sombras y corrosión,
   un umbral global no sirve). */
function mascaraAdaptativa(g, W, H, radio, C, polaridad) {
  var integral = new Float64Array((W + 1) * (H + 1));
  var x, y;
  for (y = 0; y < H; y++) {
    var sf = 0;
    for (x = 0; x < W; x++) {
      sf += g[y * W + x];
      integral[(y + 1) * (W + 1) + (x + 1)] = integral[y * (W + 1) + (x + 1)] + sf;
    }
  }
  var ink = new Uint8Array(W * H);
  for (y = 0; y < H; y++) {
    var y0 = Math.max(0, y - radio), y1 = Math.min(H - 1, y + radio);
    for (x = 0; x < W; x++) {
      var x0 = Math.max(0, x - radio), x1 = Math.min(W - 1, x + radio);
      var A = integral[y0 * (W + 1) + x0], B = integral[y0 * (W + 1) + (x1 + 1)];
      var Cc = integral[(y1 + 1) * (W + 1) + x0], D = integral[(y1 + 1) * (W + 1) + (x1 + 1)];
      var media = (D - B - Cc + A) / ((x1 - x0 + 1) * (y1 - y0 + 1));
      var v = g[y * W + x];
      ink[y * W + x] = polaridad === 'oscuro' ? (v < media - C ? 1 : 0) : (v > media + C ? 1 : 0);
    }
  }
  return ink;
}

/* Componentes conexos (8-conectividad, union-find de dos pasadas) */
function componentes(ink, W, H) {
  var etq = new Int32Array(W * H);
  var padre = [0];
  var siguiente = 1;
  function raiz(a) { while (padre[a] !== a) { padre[a] = padre[padre[a]]; a = padre[a]; } return a; }
  function unir(a, b) { a = raiz(a); b = raiz(b); if (a !== b) { if (a < b) padre[b] = a; else padre[a] = b; } }
  var x, y, i;
  for (y = 0; y < H; y++) for (x = 0; x < W; x++) {
    i = y * W + x;
    if (!ink[i]) continue;
    var vec = [];
    if (x > 0 && etq[i - 1]) vec.push(etq[i - 1]);
    if (y > 0) {
      if (etq[i - W]) vec.push(etq[i - W]);
      if (x > 0 && etq[i - W - 1]) vec.push(etq[i - W - 1]);
      if (x < W - 1 && etq[i - W + 1]) vec.push(etq[i - W + 1]);
    }
    if (!vec.length) { etq[i] = siguiente; padre[siguiente] = siguiente; siguiente++; }
    else {
      var m = vec[0], k;
      for (k = 0; k < vec.length; k++) if (vec[k] < m) m = vec[k];
      etq[i] = m;
      for (k = 0; k < vec.length; k++) if (vec[k] !== m) unir(m, vec[k]);
    }
  }
  var stats = new Map();
  for (y = 0; y < H; y++) for (x = 0; x < W; x++) {
    i = y * W + x;
    if (!ink[i]) continue;
    var r = raiz(etq[i]);
    var s = stats.get(r);
    if (!s) { s = { minX: x, maxX: x, minY: y, maxY: y, area: 0 }; stats.set(r, s); }
    if (x < s.minX) s.minX = x; if (x > s.maxX) s.maxX = x;
    if (y < s.minY) s.minY = y; if (y > s.maxY) s.maxY = y;
    s.area++;
  }
  var out = [];
  stats.forEach(function (s) {
    s.w = s.maxX - s.minX + 1; s.h = s.maxY - s.minY + 1;
    s.cx = (s.minX + s.maxX) / 2; s.cy = (s.minY + s.maxY) / 2;
    s.fill = s.area / (s.w * s.h);
    out.push(s);
  });
  return out;
}

function mediana(arr) { var a = arr.slice().sort(function (x, y) { return x - y; }); return a[Math.floor(a.length / 2)]; }
function desv(arr) {
  var m = arr.reduce(function (s, v) { return s + v; }, 0) / arr.length;
  return Math.sqrt(arr.reduce(function (s, v) { return s + (v - m) * (v - m); }, 0) / arr.length);
}

/* Quita componentes que CONTIENEN a otro candidato siendo un
   puro contorno (fill bajo): la cajita del dígito verificador
   contiene al dígito, y el que manda es el de adentro. */
function quitarContenedores(cands) {
  return cands.filter(function (a, i) {
    if (a.fill >= 0.35) return true;
    for (var j = 0; j < cands.length; j++) {
      if (i === j) continue;
      var b = cands[j];
      if (b.cx > a.minX && b.cx < a.maxX && b.cy > a.minY && b.cy < a.maxY) return false;
    }
    return true;
  });
}

/* Busca la mejor cadena vertical: componentes de altura parecida,
   centros alineados en x y pasos regulares en y. */
function buscarCadena(cands) {
  var orden = cands.slice().sort(function (a, b) { return a.cy - b.cy; });
  var mejor = null;
  for (var s = 0; s < orden.length; s++) {
    var cadena = [orden[s]];
    var pitch = orden[s].h * 1.12;
    for (var k = s + 1; k < orden.length && cadena.length < 13; k++) {
      var c = orden[k];
      var ult = cadena[cadena.length - 1];
      if (c.cy <= ult.cy) continue;
      var medH = mediana(cadena.map(function (x) { return x.h; }));
      var medCx = cadena.reduce(function (sm, x) { return sm + x.cx; }, 0) / cadena.length;
      var gap = c.cy - ult.cy;
      if (Math.abs(c.cx - medCx) > Math.max(30, medH * 0.55)) continue;
      if (c.h < medH * 0.55 || c.h > medH * 1.7) continue;
      if (cadena.length >= 2 && (gap < pitch * 0.6 || gap > pitch * 1.9)) continue;
      if (cadena.length === 1 && (gap < c.h * 0.75 || gap > c.h * 2.6)) continue;
      cadena.push(c);
      if (cadena.length >= 3) {
        var gaps = [];
        for (var m = 1; m < cadena.length; m++) gaps.push(cadena[m].cy - cadena[m - 1].cy);
        pitch = mediana(gaps);
      }
    }
    if (cadena.length < 9) continue;
    var gaps2 = [];
    for (var m2 = 1; m2 < cadena.length; m2++) gaps2.push(cadena[m2].cy - cadena[m2 - 1].cy);
    var puntaje = cadena.length * 100
      - desv(cadena.map(function (x) { return x.cx; })) * 2
      - (desv(gaps2) / (mediana(gaps2) || 1)) * 60
      - (desv(cadena.map(function (x) { return x.h; })) / (mediana(cadena.map(function (x) { return x.h; })) || 1)) * 60;
    if (!mejor || puntaje > mejor.puntaje) mejor = { cadena: cadena, puntaje: puntaje };
  }
  if (!mejor) return null;
  var cad = mejor.cadena;
  if (cad.length > 11) {
    /* Sobran componentes (ruido pegado a la tira): me quedo con
       la ventana de 11 más regular. */
    var mejorV = null, mejorP = 1e9;
    for (var v = 0; v + 11 <= cad.length; v++) {
      var sub = cad.slice(v, v + 11), gs = [];
      for (var q = 1; q < 11; q++) gs.push(sub[q].cy - sub[q - 1].cy);
      var p = desv(gs) / (mediana(gs) || 1) + desv(sub.map(function (x) { return x.h; })) / (mediana(sub.map(function (x) { return x.h; })) || 1);
      if (p < mejorP) { mejorP = p; mejorV = sub; }
    }
    mejor = { cadena: mejorV, puntaje: mejor.puntaje };
  }
  return mejor;
}

function buscarTira(g, W, H) {
  var radios = [45, 28];
  var mejor = null;
  for (var r = 0; r < radios.length; r++) {
    var pols = ['oscuro', 'claro'];
    for (var p = 0; p < pols.length; p++) {
      var ink = mascaraAdaptativa(g, W, H, radios[r], 14, pols[p]);
      var comps = componentes(ink, W, H);
      var cands = comps.filter(function (c) {
        return c.h >= H * 0.012 && c.h <= H * 0.13 &&
          c.w >= W * 0.006 && c.w <= W * 0.10 &&
          c.area >= 0.13 * c.w * c.h && c.area <= 0.98 * c.w * c.h;
      });
      cands = quitarContenedores(cands);
      var res = buscarCadena(cands);
      if (res && (!mejor || res.puntaje > mejor.puntaje || res.cadena.length > mejor.cadena.length)) {
        mejor = { cadena: res.cadena, puntaje: res.puntaje, polaridad: pols[p], ink: ink };
      } else {
        ink = null;
      }
      if (mejor && mejor.cadena.length === 11) return mejor;
    }
    if (mejor) break;
  }
  return mejor;
}

/* ---------------- geometría de la retícula ---------------- */

/* Regresión lineal y = a + b·x con su error (RMS). */
function regresion(xs, ys) {
  var n = xs.length, mx = 0, my = 0, i;
  for (i = 0; i < n; i++) { mx += xs[i]; my += ys[i]; }
  mx /= n; my /= n;
  var sxy = 0, sxx = 0;
  for (i = 0; i < n; i++) { sxy += (xs[i] - mx) * (ys[i] - my); sxx += (xs[i] - mx) * (xs[i] - mx); }
  var b = sxx > 0 ? sxy / sxx : 0;
  var a = my - b * mx;
  var rms = 0;
  for (i = 0; i < n; i++) { var e = ys[i] - (a + b * xs[i]); rms += e * e; }
  return { a: a, b: b, rms: Math.sqrt(rms / n) };
}

/* Hipótesis de asignación cadena→índices del número (0..10):
   si falta algún glifo, se prueban todas las posiciones del
   hueco; se ordenan por qué tan bien encaja la retícula. */
function hipotesis(cadena) {
  var L = cadena.length;
  if (L === 11) {
    return [{ indices: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10], rms: 0 }];
  }
  var faltan = 11 - L;
  if (faltan <= 0 || faltan > 2) return [];
  var res = [];
  var faltantes = [];
  function gen(inicio, quedan) {
    if (quedan === 0) {
      var marca = {};
      faltantes.forEach(function (p) { marca[p] = true; });
      var indices = [];
      for (var p = 0; p < 11; p++) if (!marca[p]) indices.push(p);
      var reg = regresion(indices, cadena.map(function (c) { return c.cy; }));
      var pitch = Math.abs(reg.b) || 1;
      res.push({ indices: indices, rms: reg.rms / pitch });
      return;
    }
    for (var p = inicio; p <= 11 - quedan; p++) { faltantes.push(p); gen(p + 1, quedan - 1); faltantes.pop(); }
  }
  gen(0, faltan);
  res.sort(function (a, b) { return a.rms - b.rms; });
  return res.filter(function (h) { return h.rms < 0.30; }).slice(0, 5);
}

/* ---------------- máscara de celda y plantillas ---------------- */

/* Normaliza la tinta de un bbox a la retícula de las plantillas
   (40x56) por fracción de tinta por bloque. Null si hay muy
   poca tinta (no hay glifo ahí). */
function mascaraCelda(ink, W, H, bbox) {
  var x0 = Math.max(0, Math.floor(bbox.minX)), x1 = Math.min(W - 1, Math.ceil(bbox.maxX));
  var y0 = Math.max(0, Math.floor(bbox.minY)), y1 = Math.min(H - 1, Math.ceil(bbox.maxY));
  var w = x1 - x0 + 1, h = y1 - y0 + 1;
  if (w < 4 || h < 4) return null;
  var bits = new Uint8Array(GRID_W * GRID_H);
  var tinta = 0;
  for (var gy = 0; gy < GRID_H; gy++) {
    var sy0 = y0 + Math.floor(gy * h / GRID_H), sy1 = Math.max(sy0 + 1, y0 + Math.floor((gy + 1) * h / GRID_H));
    for (var gx = 0; gx < GRID_W; gx++) {
      var sx0 = x0 + Math.floor(gx * w / GRID_W), sx1 = Math.max(sx0 + 1, x0 + Math.floor((gx + 1) * w / GRID_W));
      var cuenta = 0, totalB = 0;
      for (var y = sy0; y < sy1 && y <= y1; y++) {
        for (var x = sx0; x < sx1 && x <= x1; x++) { totalB++; if (ink[y * W + x]) cuenta++; }
      }
      if (totalB && cuenta / totalB >= 0.35) { bits[gy * GRID_W + gx] = 1; tinta++; }
    }
  }
  return tinta >= 25 ? bits : null;
}

var plantillasDecodificadas = {};
function bitsPlantilla(clave) {
  if (plantillasDecodificadas[clave]) return plantillasDecodificadas[clave];
  var buf = Buffer.from(PLANTILLAS[clave], 'base64');
  var bits = new Uint8Array(GRID_W * GRID_H);
  for (var i = 0; i < bits.length; i++) bits[i] = (buf[i >> 3] >> (7 - (i & 7))) & 1;
  plantillasDecodificadas[clave] = bits;
  return bits;
}

/* Cuenta los HUECOS (contras cerradas) de una máscara de la
   retícula: flood fill del fondo desde los bordes; lo que no se
   alcanza es hueco (área mínima 12 celdas, para ignorar ruido).
   Antes de contar se CIERRA la máscara (dilatar + erosionar
   1px): la pintura gastada abre grietas finas en los trazos y
   sin cerrar, el hueco de una «R» se escapa hacia afuera. */
function cerrarMascara(bits) {
  var dil = new Uint8Array(bits.length);
  var x, y, i;
  for (y = 0; y < GRID_H; y++) for (x = 0; x < GRID_W; x++) {
    i = y * GRID_W + x;
    if (bits[i] || (x > 0 && bits[i - 1]) || (x < GRID_W - 1 && bits[i + 1]) ||
      (y > 0 && bits[i - GRID_W]) || (y < GRID_H - 1 && bits[i + GRID_W])) dil[i] = 1;
  }
  var out = new Uint8Array(bits.length);
  for (y = 0; y < GRID_H; y++) for (x = 0; x < GRID_W; x++) {
    i = y * GRID_W + x;
    if (dil[i] && (x === 0 || dil[i - 1]) && (x === GRID_W - 1 || dil[i + 1]) &&
      (y === 0 || dil[i - GRID_W]) && (y === GRID_H - 1 || dil[i + GRID_W])) out[i] = 1;
  }
  return out;
}

function contarHuecos(bits) {
  if (!bits) return null;
  var cerrada = cerrarMascara(bits);
  var W = GRID_W, H = GRID_H;
  var visto = new Uint8Array(W * H);
  var pila = [];
  function empujar(i) { if (!visto[i] && !cerrada[i]) { visto[i] = 1; pila.push(i); } }
  var x, i;
  for (x = 0; x < W; x++) { empujar(x); empujar((H - 1) * W + x); }
  for (var y = 0; y < H; y++) { empujar(y * W); empujar(y * W + W - 1); }
  while (pila.length) {
    i = pila.pop();
    var cx = i % W, cy = (i / W) | 0;
    if (cx > 0) empujar(i - 1);
    if (cx < W - 1) empujar(i + 1);
    if (cy > 0) empujar(i - W);
    if (cy < H - 1) empujar(i + W);
  }
  var huecos = 0;
  for (i = 0; i < W * H; i++) {
    if (!cerrada[i] && !visto[i]) {
      var area = 0, p2 = [i];
      visto[i] = 1;
      while (p2.length) {
        var j = p2.pop(); area++;
        var jx = j % W, jy = (j / W) | 0;
        if (jx > 0 && !cerrada[j - 1] && !visto[j - 1]) { visto[j - 1] = 1; p2.push(j - 1); }
        if (jx < W - 1 && !cerrada[j + 1] && !visto[j + 1]) { visto[j + 1] = 1; p2.push(j + 1); }
        if (jy > 0 && !cerrada[j - W] && !visto[j - W]) { visto[j - W] = 1; p2.push(j - W); }
        if (jy < H - 1 && !cerrada[j + W] && !visto[j + W]) { visto[j + W] = 1; p2.push(j + W); }
      }
      if (area >= 12) huecos++;
    }
  }
  return huecos;
}

/* Huecos de cada carácter según las plantillas (el MÍNIMO entre
   las dos fuentes: solo se penaliza cuando ambas coinciden). */
var huecosPlantilla = {};
function huecosDe(ch) {
  if (huecosPlantilla[ch] !== undefined) return huecosPlantilla[ch];
  var fuentes = ['liberation', 'dejavu'], min = null;
  for (var f = 0; f < fuentes.length; f++) {
    var h = contarHuecos(bitsPlantilla(fuentes[f] + '_' + ch));
    if (min === null || h < min) min = h;
  }
  huecosPlantilla[ch] = min;
  return min;
}

/* Puntúa la máscara de la celda contra todas las plantillas del
   tipo (letras o dígitos), quedándose con el mejor IoU por
   carácter entre las dos fuentes. Devuelve [{ch, iou}] desc. */
function puntuarPlantillas(bits, tipo) {
  if (!bits) return [];
  var alfa = tipo === 'letra' ? 'ABCDEFGHIJKLMNOPQRSTUVWXYZ' : '0123456789';
  var fuentes = ['liberation', 'dejavu'];
  var res = [];
  for (var a = 0; a < alfa.length; a++) {
    var ch = alfa[a], mejorIou = 0;
    for (var f = 0; f < fuentes.length; f++) {
      var t = bitsPlantilla(fuentes[f] + '_' + ch);
      var inter = 0, union = 0;
      for (var i = 0; i < bits.length; i++) {
        if (bits[i] && t[i]) inter++;
        if (bits[i] || t[i]) union++;
      }
      var iou = union ? inter / union : 0;
      if (iou > mejorIou) mejorIou = iou;
    }
    res.push({ ch: ch, iou: mejorIou });
  }
  res.sort(function (x, y) { return y.iou - x.iou; });
  return res;
}

/* ---------------- OCR por celda ---------------- */

function otsu(valores) {
  var hist = new Array(256).fill(0), i;
  for (i = 0; i < valores.length; i++) hist[Math.max(0, Math.min(255, Math.round(valores[i])))]++;
  var total = valores.length, suma = 0;
  for (i = 0; i < 256; i++) suma += i * hist[i];
  var sumaB = 0, wB = 0, max = 0, umbral = 128;
  for (i = 0; i < 256; i++) {
    wB += hist[i]; if (!wB) continue;
    var wF = total - wB; if (!wF) break;
    sumaB += i * hist[i];
    var mB = sumaB / wB, mF = (suma - sumaB) / wF;
    var entre = wB * wF * (mB - mF) * (mB - mF);
    if (entre > max) { max = entre; umbral = i; }
  }
  return umbral;
}

/* Variantes de una celda para el OCR, todas con el texto NEGRO
   sobre fondo blanco a ~176px de alto:
   - 'mask': la máscara de tinta del umbral adaptativo pintada
     en limpio (sin brillos ni corrosión de la puerta).
   - 'bin': el recorte binarizado con Otsu según la polaridad.
   - 'gris': el recorte en grises con contraste (invertido si
     la pintura es clara). */
async function variantesCelda(img, ink, rect, polaridad) {
  var Jimp = require('jimp').Jimp;
  var W = img.width, H = img.height;
  var x0 = Math.max(0, Math.floor(rect.cx - rect.w / 2));
  var y0 = Math.max(0, Math.floor(rect.cy - rect.h / 2));
  var w = Math.min(W - x0, Math.ceil(rect.w));
  var h = Math.min(H - y0, Math.ceil(rect.h));
  if (w < 8 || h < 8) return [];
  var salida = [];
  if (ink) {
    var m = new Jimp({ width: w, height: h, color: 0xffffffff });
    var md = m.bitmap.data;
    for (var y = 0; y < h; y++) {
      for (var x = 0; x < w; x++) {
        if (ink[(y0 + y) * W + (x0 + x)]) {
          var j = (y * w + x) * 4;
          md[j] = 0; md[j + 1] = 0; md[j + 2] = 0;
        }
      }
    }
    m.scale(176 / h);
    salida.push({ nombre: 'mask', buffer: await m.getBuffer('image/png') });
  }
  var base = img.clone();
  base.crop({ x: x0, y: y0, w: w, h: h });
  var factor = 176 / base.height;
  var gris = base.clone();
  gris.greyscale();
  var bin = gris.clone();
  var datos = bin.bitmap.data, vals = [];
  for (var jj = 0; jj < datos.length; jj += 4) vals.push(datos[jj]);
  var t = otsu(vals);
  for (var k = 0; k < datos.length; k += 4) {
    var esTinta = polaridad === 'oscuro' ? (datos[k] <= t) : (datos[k] >= t);
    var v = esTinta ? 0 : 255;
    datos[k] = v; datos[k + 1] = v; datos[k + 2] = v;
  }
  bin.scale(factor);
  salida.push({ nombre: 'bin', buffer: await bin.getBuffer('image/png') });
  gris.contrast(0.3);
  if (polaridad === 'claro') gris.invert();
  gris.scale(factor);
  salida.push({ nombre: 'gris', buffer: await gris.getBuffer('image/png') });
  return salida;
}

/* Lee UNA celda con el worker compartido: PSM 10 sobre las tres
   variantes y PSM 8 sobre mask/gris (lista blanca completa: el
   tipo de la posición se decide después, porque con huecos la
   posición de cada glifo puede variar). Devuelve {car: votos}.
   Restaura los parámetros del worker al terminar. */
async function ocrCelda(worker, img, ink, rect, polaridad) {
  var votos = {};
  var vars = await variantesCelda(img, ink, rect, polaridad);
  if (!vars.length) return votos;
  function porNombre(n) {
    for (var i = 0; i < vars.length; i++) if (vars[i].nombre === n) return vars[i];
    return null;
  }
  try {
    await worker.setParameters({ tessedit_char_whitelist: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789' });
    var pasadas = [
      { psm: '10', vars: ['mask', 'bin', 'gris'] },
      { psm: '8', vars: ['mask', 'gris'] }
    ];
    for (var p = 0; p < pasadas.length; p++) {
      await worker.setParameters({ tessedit_pageseg_mode: pasadas[p].psm });
      for (var i = 0; i < pasadas[p].vars.length; i++) {
        var v = porNombre(pasadas[p].vars[i]);
        if (!v) continue;
        var rec = await worker.recognize(v.buffer);
        var limpio = String(rec.data.text || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
        if (limpio.length) {
          var ch = limpio[0];
          votos[ch] = (votos[ch] || 0) + 1;
        }
      }
    }
  } finally {
    try {
      await worker.setParameters({ tessedit_pageseg_mode: '3', tessedit_char_whitelist: '' });
    } catch (e) { /* el worker se restaura en la siguiente pasada */ }
  }
  return votos;
}

/* Rectángulo de recorte de una celda: el bbox del componente
   con margen generoso (el margen hace de borde para el OCR). */
function rectDeComp(c, medH) {
  var w = Math.max(c.w * 1.7, medH * 0.95);
  var h = c.h * 1.38;
  return { cx: c.cx, cy: c.cy, w: w, h: h };
}

/* ---------------- candidatos por posición ---------------- */

var LMAP = { '0': 'O', '1': 'I', '2': 'Z', '5': 'S', '6': 'G', '8': 'B', '4': 'A' };
var DMAP = { 'O': '0', 'Q': '0', 'D': '0', 'C': '0', 'G': '6', 'S': '5', 'B': '8', 'Z': '2', 'I': '1', 'L': '1', 'A': '4', 'T': '7' };
var CONF_L = {
  'O': ['Q', 'D', 'C'], 'Q': ['O', 'C'], 'C': ['S', 'G', 'O'], 'G': ['C', 'S'], 'S': ['C'],
  'I': ['L', 'T', 'Z', 'J'], 'L': ['I'], 'T': ['I', 'Z'], 'Z': ['I'], 'U': ['V'], 'V': ['U'],
  'B': ['R'], 'R': ['B'], 'J': ['I'], 'X': ['Y'], 'Y': ['X'], 'A': ['H'], 'H': ['A'],
  'E': ['F'], 'F': ['E'], 'P': ['R'], 'D': ['O', 'Q']
};
var CONF_D = {
  '0': ['8'], '1': ['7'], '2': ['7'], '3': ['8'], '4': ['9'],
  '5': ['6'], '6': ['5', '8'], '7': ['1'], '8': ['3', '9', '0'], '9': ['8', '3']
};

/* Junta las evidencias de una celda en la lista de candidatos
   de una posición (letra o dígito) con costos:
   - OCR: 4-5 votos = 0, 3 = 1, 2 = 2, 1 = 3.
   - Carácter cruzado (dígito leído en zona de letras y al
     revés) suma +2.
   - Plantillas: la mejor con IoU ≥ 0.55 entra a costo 0 (si
     coincide con la del OCR, la confirma); 0.42-0.55 a costo 1;
     0.38-0.42 a costo 2; la segunda (IoU ≥ 0.40) a costo 3.
   - Huecos: un candidato que promete MÁS huecos de los que la
     celda muestra paga +2 (un «8» no puede verse con un solo
     hueco: la pintura gastada abre huecos, no los crea).
   - Expansión por confusión típica: costo 4. */
function construirCandidatos(votos, tipo, plantillas, huecosCelda) {
  var mapa = {};
  function poner(ch, costo) { if (mapa[ch] === undefined || costo < mapa[ch]) mapa[ch] = costo; }
  var lecturas = Object.keys(votos).sort(function (a, b) { return votos[b] - votos[a]; });
  lecturas.forEach(function (ch) {
    var costo = Math.max(0, 4 - Math.min(5, votos[ch]));
    if (tipo === 'letra') {
      if (/[A-Z]/.test(ch)) poner(ch, costo);
      else if (LMAP[ch]) poner(LMAP[ch], costo + 2);
    } else {
      if (/[0-9]/.test(ch)) poner(ch, costo);
      else if (DMAP[ch]) poner(DMAP[ch], costo + 2);
    }
  });
  if (plantillas && plantillas.length) {
    var p0 = plantillas[0];
    if (p0.iou >= 0.55) poner(p0.ch, 0);
    else if (p0.iou >= 0.42) poner(p0.ch, 1);
    else if (p0.iou >= 0.38) poner(p0.ch, 2);
    if (plantillas.length > 1 && plantillas[1].iou >= 0.40) poner(plantillas[1].ch, 3);
  }
  var base = Object.keys(mapa);
  var conf = tipo === 'letra' ? CONF_L : CONF_D;
  base.forEach(function (ch) {
    (conf[ch] || []).forEach(function (alt) { poner(alt, 4); });
  });
  if (huecosCelda !== null && huecosCelda !== undefined) {
    Object.keys(mapa).forEach(function (ch) {
      var hp = huecosDe(ch);
      if (hp !== null && hp > huecosCelda) mapa[ch] += 2;
    });
  }
  var lista = Object.keys(mapa).map(function (ch) { return { ch: ch, costo: mapa[ch] }; });
  lista.sort(function (a, b) { return a.costo - b.costo; });
  return lista.slice(0, 6);
}

/* ---------------- resolución ISO 6346 ---------------- */

/* Resuelve las 11 listas de candidatos: prefijo BIC conocido +
   dígito verificador impreso que cuadra. Gana la combinación
   ÚNICA de menor costo (tope 10). Una celda sin candidatos se
   trata como libre (costo 6): la ecuación del verificador y la
   lista BIC la rellenan solo si el resto es sólido. */
function resolver(cands) {
  var listas = cands.map(function (lista, pos) {
    if (lista && lista.length) return lista;
    var alfa = pos < 4 ? 'ABCDEFGHIJKLMNOPQRSTUVWXYZ' : '0123456789';
    return alfa.split('').map(function (ch) { return { ch: ch, costo: 6 }; });
  });
  function producto(ls) { return ls.reduce(function (p, l) { return p * l.length; }, 1); }
  var letrasL = listas.slice(0, 4);
  while (producto(letrasL) > 60000) {
    letrasL = letrasL.map(function (l) { return l.length > 2 ? l.slice(0, l.length - 1) : l; });
  }
  var digsL = listas.slice(4, 10);
  while (producto(digsL) > 400000) {
    digsL = digsL.map(function (l) { return l.length > 2 ? l.slice(0, l.length - 1) : l; });
  }
  /* Letras: solo combinaciones que sean un BIC conocido */
  var letrasOk = [];
  var i0, i1, i2, i3;
  for (i0 = 0; i0 < letrasL[0].length; i0++)
    for (i1 = 0; i1 < letrasL[1].length; i1++)
      for (i2 = 0; i2 < letrasL[2].length; i2++)
        for (i3 = 0; i3 < letrasL[3].length; i3++) {
          var letras = letrasL[0][i0].ch + letrasL[1][i1].ch + letrasL[2][i2].ch + letrasL[3][i3].ch;
          if (!esConocido(letras)) continue;
          var sumaL = VAL[letras[0]] + VAL[letras[1]] * 2 + VAL[letras[2]] * 4 + VAL[letras[3]] * 8;
          var costoL = letrasL[0][i0].costo + letrasL[1][i1].costo + letrasL[2][i2].costo + letrasL[3][i3].costo;
          letrasOk.push({ letras: letras, suma: sumaL, costo: costoL });
        }
  if (!letrasOk.length) return null;
  /* Dígitos de la serie agrupados por resto módulo 11 */
  var porResto = {};
  var digsArr = digsL;
  var idxs = [0, 0, 0, 0, 0, 0];
  function enumDig(nivel, sumaD, costoD, digs) {
    if (nivel === 6) {
      var resto = sumaD % 11;
      var prev = porResto[resto];
      if (!prev || costoD < prev.costo) porResto[resto] = { digs: digs, costo: costoD, empate: false };
      else if (costoD === prev.costo && digs !== prev.digs) prev.empate = true;
      return;
    }
    for (var t = 0; t < digsArr[nivel].length; t++) {
      idxs[nivel] = t;
      enumDig(nivel + 1, sumaD + parseInt(digsArr[nivel][t].ch, 10) * Math.pow(2, 4 + nivel), costoD + digsArr[nivel][t].costo, digs + digsArr[nivel][t].ch);
    }
  }
  enumDig(0, 0, 0, '');
  /* Verificador: candidatos de la celda 10 (o calculado) */
  var celdaCheckLibre = !(cands[10] && cands[10].length);
  var costoCheckPorDigito = {};
  listas[10].forEach(function (c) { costoCheckPorDigito[c.ch] = c.costo; });
  var mejor = null, empate = false;
  letrasOk.forEach(function (L) {
    Object.keys(porResto).forEach(function (restoKey) {
      var D = porResto[restoKey];
      /* porResto se indexó por sumaD % 11; el resto total
         es (sumaL + sumaD) % 11 */
      var resto = ((L.suma % 11) + parseInt(restoKey, 10)) % 11;
      var dv = resto === 10 ? 0 : resto;
      var costoCheck;
      if (celdaCheckLibre) costoCheck = 3;
      else {
        if (costoCheckPorDigito[String(dv)] === undefined) return;
        costoCheck = costoCheckPorDigito[String(dv)];
      }
      var total = L.costo + D.costo + costoCheck;
      var numero = L.letras + D.digs + String(dv);
      if (!mejor || total < mejor.total) { mejor = { numero: numero, total: total }; empate = !!D.empate; }
      else if (total === mejor.total && numero !== mejor.numero) empate = true;
      else if (total === mejor.total && numero === mejor.numero && D.empate) empate = true;
    });
  });
  if (!mejor || empate || mejor.total > 10) return null;
  if (!ocrNumero.digitoOK(mejor.numero)) return null;
  return mejor.numero;
}

/* ---------------- entrada principal ---------------- */

/* Intenta leer el número apilado en vertical de una foto.
   Devuelve {numero, patron, detalle}: numero solo si validó
   ISO 6346 con prefijo BIC; patron = se encontró la tira
   (la foto SÍ trae un número pintado, aunque no se validara);
   detalle trae los candidatos por celda de cada hipótesis
   probada, para diagnóstico. */
async function intentarVertical(worker, buffer) {
  var Jimp = require('jimp').Jimp;
  var img = await Jimp.read(buffer);
  if (img.height > 1500) img.scale(1500 / img.height);
  var W = img.width, H = img.height;
  var gr = grisDe(img);
  var tira = buscarTira(gr.g, W, H);
  gr = null;
  if (!tira) return { numero: null, patron: false, detalle: null };
  var cadena = tira.cadena;
  var ink = tira.ink;
  var medH = mediana(cadena.map(function (c) { return c.h; }));
  var medW = mediana(cadena.map(function (c) { return c.w; }));
  /* OCR + plantillas de cada glifo de la cadena, una sola vez
     (la posición exacta se decide después, por hipótesis) */
  var datosPorComp = [];
  var i;
  for (i = 0; i < cadena.length; i++) {
    var comp = cadena[i];
    var votos = await ocrCelda(worker, img, ink, rectDeComp(comp, medH), tira.polaridad);
    var bits = mascaraCelda(ink, W, H, comp);
    datosPorComp.push({ votos: votos, bits: bits });
  }
  var hips = hipotesis(cadena);
  var detalle = { polaridad: tira.polaridad, cadena: cadena.length, intentos: [] };
  for (var h = 0; h < hips.length; h++) {
    var indices = hips[h].indices;
    var regY = regresion(indices, cadena.map(function (c) { return c.cy; }));
    var regX = regresion(indices, cadena.map(function (c) { return c.cx; }));
    var cands = [];
    var celdasInfo = [];
    for (var pos = 0; pos < 11; pos++) {
      var tipo = pos < 4 ? 'letra' : 'digito';
      var ci = indices.indexOf(pos);
      var votos, bits;
      if (ci >= 0) {
        votos = datosPorComp[ci].votos;
        bits = datosPorComp[ci].bits;
      } else {
        /* Celda sin glifo detectado: se recorta de la retícula */
        var cxp = regX.a + regX.b * pos, cyp = regY.a + regY.b * pos;
        var rect = { cx: cxp, cy: cyp, w: Math.max(medW * 1.7, medH * 0.95), h: medH * 1.38 };
        votos = await ocrCelda(worker, img, ink, rect, tira.polaridad);
        bits = mascaraCelda(ink, W, H, { minX: cxp - medW / 2, maxX: cxp + medW / 2, minY: cyp - medH / 2, maxY: cyp + medH / 2 });
      }
      var plantillas = puntuarPlantillas(bits, tipo);
      var huecosCelda = contarHuecos(bits);
      var lista = construirCandidatos(votos, tipo, plantillas, huecosCelda);
      cands.push(lista);
      celdasInfo.push({
        pos: pos, crudo: votos, huecos: huecosCelda,
        plantilla: plantillas.length ? plantillas[0].ch + '@' + plantillas[0].iou.toFixed(2) : null,
        candidatos: lista
      });
    }
    detalle.intentos.push({ indices: indices, rms: hips[h].rms, celdas: celdasInfo });
    detalle.celdas = celdasInfo;
    var numero = resolver(cands);
    if (numero) return { numero: numero, patron: true, detalle: detalle };
  }
  return { numero: null, patron: true, detalle: detalle };
}

module.exports = {
  intentarVertical: intentarVertical,
  _resolver: resolver,
  _construirCandidatos: construirCandidatos,
  _puntuarPlantillas: puntuarPlantillas,
  _mascaraCelda: mascaraCelda
};
