/* ============================================================
   OCR de fotos de contenedores.
   ------------------------------------------------------------
   Lee la foto en varias pasadas y se queda con el resultado
   más confiable (ver niveles en ocr-numero.js):
   1. Foto original, imagen mejorada (grande, grises, contraste)
      y recorte superior mejorado (donde va pintado el número).
   2. Si así no sale un nivel A, las mismas variantes con la
      foto GIRADA ±90°: en las puertas el número suele ir
      pintado en VERTICAL (letras una debajo de otra) y en la
      orientación normal el OCR no lo lee.
   3. Si sigue sin nivel A, la rama VERTICAL (ocr-vertical.js):
      el número APILADO en columna con glifos derechos se busca
      por componentes conexos y se lee glifo por glifo.
   4. Si ningún resultado es de nivel A, otra pasada en modo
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
var ocrCarga = require('./ocr-carga');
var extraerCarga = ocrCarga.extraerCarga;
var ocrVertical = require('./ocr-vertical');

var workerPromise = null;
var cola = Promise.resolve();
var trabajosWorker = 0; /* para reciclar el worker y liberar memoria */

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

/* Variantes con la foto GIRADA (para el número de contenedor
   en vertical): se gira la imagen ±90° y se reutilizan las
   MISMAS variantes (original, mejorada, recorte, zona) ya en
   el marco girado, donde el número queda horizontal. La
   lectura pasa por la validación ISO 6346 de siempre
   (extraerConNivel / porDigitos): sin dígito verificador
   válido no se acepta ningún número de estas pasadas. */
async function variantesRotadas(buffer, angulo) {
  var Jimp = require('jimp').Jimp;
  var img = await Jimp.read(buffer);
  try { img.rotate(angulo); } catch (e) { img.rotate({ angle: angulo }); }
  var rotado = await img.getBuffer('image/png');
  return await variantes(rotado);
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

/* Variantes para la Loading List (carga): el número va impreso
   grande en el encabezado, a la izquierda junto al código de
   barras. Recortes A COLOR (los grises con contraste fallaron
   en la foto real de prueba). Si la foto viene girada, se prueba
   también rotada ±90°. */
async function variantesCarga(buffer, angulo) {
  var Jimp = require('jimp').Jimp;
  var img = await Jimp.read(buffer);
  if (angulo) {
    try { img.rotate(angulo); } catch (e) { img.rotate({ angle: angulo }); }
  }
  var out = [];
  /* La franja del número varía según cuánto escritorio salga en
     la foto (en una lista empezaba al 33% y en otra al 20%), así
     que los recortes van anchos: del 8% al 50% de la altura. */
  var zona = img.clone();
  zona.crop({ x: 0, y: Math.floor(img.height * 0.08), w: Math.floor(img.width * 0.58), h: Math.floor(img.height * 0.40) });
  if (zona.width < 1400) zona.scale(1400 / zona.width);
  out.push({ nombre: 'carga-zona', buffer: await zona.getBuffer('image/png') });
  var mitad = img.clone();
  mitad.crop({ x: 0, y: Math.floor(img.height * 0.10), w: Math.floor(img.width * 0.62), h: Math.floor(img.height * 0.40) });
  if (mitad.width < 1400) mitad.scale(1400 / mitad.width);
  out.push({ nombre: 'carga-mitad', buffer: await mitad.getBuffer('image/png') });
  /* Banda superior completa: en la lista mixta girada fue la
     que mejor leyó el número; da la tercera lectura para
     corroborar. */
  var banda = img.clone();
  banda.crop({ x: 0, y: 0, w: img.width, h: Math.floor(img.height * 0.38) });
  if (banda.width < 1600) banda.scale(1600 / banda.width);
  out.push({ nombre: 'carga-banda', buffer: await banda.getBuffer('image/png') });
  return out;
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
        if (r && r.nivel === 'A') break; /* ya leyó: no gastar más pasadas ni memoria */
      }
      var elegido = elegir(resultados);
      var dig = porDigitos(textos);
      if (dig) { elegido = { numero: dig, nivel: 'A' }; patron = true; }
      /* Sin nivel A en la orientación normal: el número puede ir
         pintado en VERTICAL (la foto de puerta típica del equipo
         de WeCharmer) y solo se lee girando la foto. Se prueban
         las variantes rotadas ±90° con la MISMA validación ISO
         6346 (extraerConNivel / elegir / porDigitos). Va ANTES
         de la rama de cargas y de cualquier pase PSM 11: ese
         modo degrada el worker y las rotadas saldrían basura. */
      if (!elegido || elegido.nivel !== 'A') {
        var angsN = [90, -90];
        for (var aN = 0; aN < angsN.length; aN++) {
          if (elegido && elegido.nivel === 'A') break;
          try {
            var varsRot = await variantesRotadas(buffer, angsN[aN]);
            for (i = 0; i < varsRot.length; i++) {
              rec = await worker.recognize(varsRot[i].buffer);
              textos.push(rec.data.text);
              if (detectarPatron(rec.data.text)) patron = true;
              r = extraerConNivel(rec.data.text);
              if (r) resultados.push(r);
              varsRot[i].buffer = null; /* liberar memoria */
              if (r && r.nivel === 'A') break; /* ya leyó: no gastar más pasadas */
            }
          } catch (e) { /* rotación no disponible */ }
          elegido = elegir(resultados) || elegido;
          dig = porDigitos(textos);
          if (dig) { elegido = { numero: dig, nivel: 'A' }; patron = true; }
        }
      }
      /* Sin nivel A todavía: el número puede ir APILADO en
         columna vertical (glifos derechos, uno debajo de otro),
         el formato real de muchas puertas. Ni la pasada normal
         ni la de la foto girada lo leen (al girar, los glifos
         quedan de lado). La rama vertical lo busca por
         componentes + OCR glifo por glifo, con la misma
         validación ISO 6346. Va ANTES de la rama de cargas y de
         cualquier pase PSM 11 (ese modo degrada el worker). */
      if (!elegido || elegido.nivel !== 'A') {
        try {
          var vert = await ocrVertical.intentarVertical(worker, buffer);
          if (vert.patron) patron = true;
          if (vert.numero) elegido = { numero: vert.numero, nivel: 'A' };
        } catch (e) { /* sin lectura vertical */ }
      }
      /* Sin número de contenedor: puede ser la foto de una Loading
         List (una CARGA/traila). Se busca su número (#13151LD,
         #20870) en recortes del encabezado, con corroboración de
         2+ pasadas (no hay dígito verificador que lo valide).
         Va ANTES del pase PSM 11 de contenedores: ese modo deja
         el worker degradado y la lista se leería mal. */
      var carga = null;
      if (!elegido) {
        var textosZona = [];
        var varsC = await variantesCarga(buffer, 0);
        for (i = 0; i < varsC.length; i++) {
          rec = await worker.recognize(varsC[i].buffer);
          textosZona.push(rec.data.text);
          textos.push(rec.data.text);
          if (extraerCarga(textosZona, textos)) break; /* ya corroboró */
        }
        carga = extraerCarga(textosZona, textos);
        for (i = 1; i < varsC.length; i++) varsC[i].buffer = null; /* liberar memoria */
        if (!carga) {
          /* La foto pudo venir girada (la lista se fotografió de
             lado): se reintenta con la imagen rotada ±90°. Va
             ANTES del pase PSM 11: ese modo degrada el worker y
             las rotaciones saldrían como basura (pasó en pruebas
             con la lista mixta #20870). */
          var angs = [90, -90];
          var varsR90 = null, tzR90 = null;
          for (var a = 0; a < angs.length && !carga; a++) {
            try {
              var varsR = await variantesCarga(buffer, angs[a]);
              var tzR = [];
              for (i = 0; i < varsR.length; i++) {
                rec = await worker.recognize(varsR[i].buffer);
                tzR.push(rec.data.text);
                textos.push(rec.data.text);
              }
              if (angs[a] === 90) { varsR90 = varsR; tzR90 = tzR; }
              carga = extraerCarga(tzR, textos);
            } catch (e) { /* rotación no disponible */ }
          }
        }
        if (!carga) {
          try {
            usoPSM11 = true;
            await worker.setParameters({ tessedit_pageseg_mode: '11' });
            rec = await worker.recognize(varsC[0].buffer);
            textosZona.push(rec.data.text);
            textos.push(rec.data.text);
            carga = extraerCarga(textosZona, textos);
            /* Último recurso: PSM 11 también sobre la zona ROTADA
               (una lista girada pudo quedar a UNA sola lectura de
               corroborarse; pasó en pruebas con la lista girada) */
            if (!carga && varsR90) {
              rec = await worker.recognize(varsR90[0].buffer);
              textos.push(rec.data.text);
              carga = extraerCarga((tzR90 || []).concat([rec.data.text]), textos);
            }
            await worker.setParameters({ tessedit_pageseg_mode: '3' });
          } catch (e) { /* sin pase extra */ }
          carga = carga || extraerCarga(textosZona, textos);
        }
      }
      if ((!elegido || elegido.nivel !== 'A') && !carga) {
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
      cb({ numero: elegido ? elegido.numero : null, patron: patron, carga: carga });
    } catch (e) {
      console.log('OCR falló: ' + e.message);
      cb({ numero: null, patron: false, carga: null });
    }
    /* OJO: en este tesseract, tras un pase en PSM 11 el worker ya
       NO vuelve a leer bien aunque se regrese el parámetro a 3
       (comprobado: la zona del número salía como basura y la foto
       siguiente fallaba). Si este trabajo usó PSM 11, el worker
       se destruye y el siguiente trabajo crea uno fresco. */
    trabajosWorker++;
    var rssMB = Math.round(process.memoryUsage().rss / 1048576);
    if (worker && (usoPSM11 || trabajosWorker >= 15 || rssMB > 320)) {
      console.log('OCR: reciclando worker (trabajos=' + trabajosWorker + ', rss=' + rssMB + 'MB, psm11=' + usoPSM11 + ')');
      try { await worker.terminate(); } catch (e) {}
      workerPromise = null;
      trabajosWorker = 0;
    }
  });
}

module.exports = { leerNumeroDeFoto: leerNumeroDeFoto };
