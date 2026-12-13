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

var extraerConNivel = require('./ocr-numero').extraerConNivel;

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

/* Lee el número de contenedor de una foto; cb(numero o null) */
function leerNumeroDeFoto(buffer, cb) {
  cola = cola.then(async function () {
    try {
      var worker = await obtenerWorker();
      var vars = await variantes(buffer);
      var resultados = [];
      var i, rec, r;
      for (i = 0; i < vars.length; i++) {
        rec = await worker.recognize(vars[i].buffer);
        r = extraerConNivel(rec.data.text);
        if (r) resultados.push(r);
      }
      var elegido = elegir(resultados);
      if (!elegido || elegido.nivel !== 'A') {
        try {
          await worker.setParameters({ tessedit_pageseg_mode: '11' });
          for (i = 1; i < vars.length; i++) {
            rec = await worker.recognize(vars[i].buffer);
            r = extraerConNivel(rec.data.text);
            if (r) resultados.push(r);
          }
        } catch (e) { /* sin pase extra */ }
        try { await worker.setParameters({ tessedit_pageseg_mode: '3' }); } catch (e) {}
        elegido = elegir(resultados) || elegido;
      }
      cb(elegido ? elegido.numero : null);
    } catch (e) {
      console.log('OCR falló: ' + e.message);
      cb(null);
    }
  });
}

module.exports = { leerNumeroDeFoto: leerNumeroDeFoto };
