/* ============================================================
   OCR de fotos de contenedores.
   ------------------------------------------------------------
   Lee la foto en varias pasadas y se queda con el resultado
   más confiable (ver niveles en ocr-numero.js):
   1. Foto original, imagen mejorada (grande, grises, contraste)
      y recorte superior mejorado (donde va pintado el número).
   2. Si ningún resultado es de nivel A, otra pasada en modo
      «texto disperso» (PSM 11) sobre las variantes mejoradas.
   Los trabajos se encolan: un solo worker de tesseract.
   ============================================================ */

'use strict';

var ocrNumero = require('./ocr-numero');
var extraerConNivel = ocrNumero.extraerConNivel;
var detectarPatron = ocrNumero.detectarPatron;
var detectarDigitos = ocrNumero.detectarDigitos;
var resolverPorDigitos = ocrNumero.resolverPorDigitos;
var desempatarPorLetras = ocrNumero.desempatarPorLetras;

var workerPromise = null;
var cola = Promise.resolve();

function obtenerWorker() {
  if (!workerPromise) {
    workerPromise = (async function () {
      var tesseract = require('tesseract.js');
      return await tesseract.createWorker('eng', undefined, {
        langPath: __dirname, cachePath: __dirname, gzip: true
      });
    })();
    ocrFalloCache();
  }
  return workerPromise;
}
function ocrFalloCache() {
  workerPromise.catch(function () { workerPromise = null; });
}

/* Variantes de la imagen para el OCR */
async function variantes(buffer) {
  var vars = [{ nombre: 'original', buffer: buffer }];
  try {
    var Jimp = require('jimp').Jimp;
    var img = await Jimp.read(buffer);
    var factor = img.width < 1600 ? (1600 / img.width) : 1;
    var mej = img.clone();
    if (factor > 1) mej.scale(factor);
    mej.greyscale().contrast(0.3);
    vars.push({ nombre: 'mejorada', buffer: await mej.getBuffer('image/png') });
    var crop = img.clone();
    crop.crop({ x: 0, y: 0, w: img.width, h: Math.floor(img.height * 0.55) });
    if (factor > 1) crop.scale(factor);
    crop.greyscale().contrast(0.3);
    vars.push({ nombre: 'recorte', buffer: await crop.getBuffer('image/png') });
    /* Zona del número: en las puertas va pintado arriba a la
       derecha. Recortarla y agrandarla le da al OCR una lectura
       mucho más limpia que la foto completa. Van DOS versiones:
       en grises y A COLOR — en la foto real del MSMU amarillo,
       el color leyó «uSMU 699361 0» y los grises lo destrozaron. */
    var zx = Math.floor(img.width * 0.30), zy = Math.floor(img.height * 0.03);
    var zona = img.clone();
    zona.crop({ x: zx, y: zy, w: img.width - zx, h: Math.floor(img.height * 0.40) });
    var fz = zona.width < 1600 ? (1600 / zona.width) : 1;
    if (fz > 1) zona.scale(fz);
    zona.greyscale().contrast(0.3);
    vars.push({ nombre: 'zona-numero', buffer: await zona.getBuffer('image/png') });
    var zonaC = img.clone();
    zonaC.crop({ x: zx, y: zy, w: img.width - zx, h: Math.floor(img.height * 0.40) });
    if (fz > 1) zonaC.scale(fz);
    vars.push({ nombre: 'zona-color', buffer: await zonaC.getBuffer('image/png') });
  } catch (e) {
    console.log('Sin variantes de imagen (jimp): ' + e.message);
  }
  return vars;
}

/* Elige el mejor resultado: nivel A > B > C; dentro del nivel,
   el número que más se repite entre pasadas. El nivel A
   (naviera conocida + dígito válido) se acepta con una sola
   pasada; los niveles B y C necesitan que DOS pasadas
   independientes den el mismo número (una sola lectura con
   prefijo desconocido puede ser una coincidencia falsa). */
function elegir(resultados) {
  if (!resultados.length) return null;
  var niveles = ['A', 'B', 'C'];
  for (var n = 0; n < niveles.length; n++) {
    var arr = [];
    resultados.forEach(function (r) { if (r.nivel === niveles[n]) arr.push(r.numero); });
    if (!arr.length) continue;
    var conteo = {}, mejor = null, mejorN = 0;
    arr.forEach(function (x) {
      conteo[x] = (conteo[x] || 0) + 1;
      if (conteo[x] > mejorN) { mejorN = conteo[x]; mejor = x; }
    });
    var minimo = niveles[n] === 'A' ? 1 : 2;
    if (mejor && mejorN >= minimo) return { numero: mejor, nivel: niveles[n] };
  }
  return null;
}

/* Lee el número de contenedor de una foto.
   cb({ numero: <número o null>, patron: <true si la foto trae
   algo con forma de número de contenedor, aunque no valide> }).
   El «patrón» distingue la puerta de un contenedor nuevo (trae
   el número pintado) del candado (no trae nada): una foto CON
   patrón jamás se pega al contenedor anterior. */
/* Respaldo por SOLO DÍGITOS: si la misma serie de 6 dígitos +
   verificador se leyó en 2+ pasadas y UNA SOLA naviera conocida
   completa un número válido con esos dígitos, ese es el número
   (las letras pudieron leerse mal; los dígitos, corroborados
   entre pasadas, mandan). Devuelve el número o null. */
function porDigitos(textos) {
  var conteo = {};
  textos.forEach(function (t) {
    detectarDigitos(t).forEach(function (d) {
      var k = d.serie6 + d.suelto;
      conteo[k] = (conteo[k] || 0) + 1;
    });
  });
  for (var k in conteo) {
    if (conteo[k] < 2) continue;
    var cands = resolverPorDigitos(k.substr(0, 6), k[6]);
    if (cands.length === 1) return cands[0];
    if (cands.length > 1) {
      /* Varias navieras validan con los mismos dígitos (el
         verificador solo filtra ~1/11): desempatan las letras
         leídas en las pasadas, aunque vengan mal leídas. */
      var des = desempatarPorLetras(cands, textos);
      if (des) return des;
    }
  }
  return null;
}

function leerNumeroDeFoto(buffer, cb) {
  cola = cola.then(async function () {
    var worker = null;
    var usoPSM11 = false;
    try {
      worker = await obtenerWorker();
      var vars = await variantes(buffer);
      var resultados = [];
      var textos = [];
      var patron = false;
      var i, rec, r;
      for (i = 0; i < vars.length; i++) {
        rec = await worker.recognize(vars[i].buffer);
        textos.push(rec.data.text);
        if (detectarPatron(rec.data.text)) patron = true;
        r = extraerConNivel(rec.data.text);
        if (r) resultados.push(r);
      }
      var elegido = elegir(resultados);
      var dig = porDigitos(textos);
      if (dig) { elegido = { numero: dig, nivel: 'A' }; patron = true; }
      if (!elegido || elegido.nivel !== 'A') {
        try {
          usoPSM11 = true;
          await worker.setParameters({ tessedit_pageseg_mode: '11' });
          for (i = 1; i < vars.length; i++) {
            rec = await worker.recognize(vars[i].buffer);
            textos.push(rec.data.text);
            if (detectarPatron(rec.data.text)) patron = true;
            r = extraerConNivel(rec.data.text);
            if (r) resultados.push(r);
          }
        } catch (e) { /* sin pase extra */ }
        elegido = elegir(resultados) || elegido;
        dig = porDigitos(textos);
        if (dig) { elegido = { numero: dig, nivel: 'A' }; patron = true; }
      }
      cb({ numero: elegido ? elegido.numero : null, patron: patron });
    } catch (e) {
      console.log('OCR falló: ' + e.message);
      cb({ numero: null, patron: false });
    }
    /* OJO: en este tesseract, tras un pase en PSM 11 el worker ya
       NO vuelve a leer bien aunque se regrese el parámetro a 3
       (comprobado: la zona del número salía como basura y la foto
       siguiente fallaba). Si este trabajo usó PSM 11, el worker
       se destruye y el siguiente trabajo crea uno fresco. */
    if (usoPSM11 && worker) {
      try { await worker.terminate(); } catch (e) {}
      workerPromise = null;
    }
  });
}

module.exports = { leerNumeroDeFoto: leerNumeroDeFoto };
