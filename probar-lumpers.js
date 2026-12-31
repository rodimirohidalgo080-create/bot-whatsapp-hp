'use strict';
/* Prueba en memoria: registro, login, grupo, reportar, manager, reporte, desactivar. */
var assert = require('assert'), crypto = require('crypto');
var db = { vl: { contenedores: { x1: { numero: 'MSKU1234567', fecha: '2026-12-30', operacion: 'Descarga', lumper: 'Companero Yiyo', grupo: 'Yiyo', grupoSlug: 'yiyo', numFotos: 2 },
  x2: { numero: 'TCLU7654321', fecha: '2026-12-30', operacion: 'Descarga', lumper: 'Otro Flaco', grupo: 'Flaco', grupoSlug: 'flaco', numFotos: 1 },
  x3: { numero: '13870LD', fecha: '2026-12-30', operacion: 'Carga', tipoCarga: 'Floor', lumper: 'Companero Yiyo', grupo: 'Yiyo', grupoSlug: 'yiyo', numFotos: 2 },
  x4: { numero: '13866LD', fecha: '2026-12-29', operacion: 'Carga', tipoCarga: 'Mixta', lumper: 'Companero Yiyo', grupo: 'Yiyo', grupoSlug: 'yiyo', numFotos: 2 },
  x5: { numero: '13850LD', fecha: '2026-12-20', operacion: 'Carga', tipoCarga: 'Floor', lumper: 'Companero Yiyo', grupo: 'Yiyo', grupoSlug: 'yiyo', numFotos: 2 } }, config: { lumpers: {}, pagosLumpers: {} } }, fotosVL: {} };
function get(p) { return p.split('/').filter(Boolean).reduce(function (o, k) { return o && o[k]; }, db); }
function set(p, v) { var ks = p.split('/').filter(Boolean), o = db; ks.slice(0, -1).forEach(function (k) { o = o[k] = o[k] || {}; }); o[ks[ks.length - 1]] = v; }
var seq = 0;
function fb(m, ruta, cuerpo, cb) {
  if (m === 'GET') return cb(null, 200, JSON.parse(JSON.stringify(get(ruta) || null)));
  if (m === 'PUT') { set(ruta, cuerpo); return cb(null, 200, cuerpo); }
  if (m === 'PATCH') { var o = get(ruta) || {}; Object.assign(o, cuerpo); set(ruta, o); return cb(null, 200, o); }
  if (m === 'POST') { var id = 'id' + (++seq); set(ruta + '/' + id, cuerpo); return cb(null, 200, { name: id }); }
  cb(new Error(m));
}
function hash(tel, pin) { return crypto.createHash('sha256').update(tel + ':' + pin).digest('hex'); }
var L = require('./lumpers').crear({ fb: fb, hoyLA: function () { return '2026-12-30'; },
  normalizarNumero: function (n) { return String(n).toUpperCase(); },
  extraerContenedor: function (t) { var m = String(t).match(/[A-Z]{4}\d{7}/i); return m && m[0].toUpperCase(); },
  extraerCargaTexto: function () { return null; },
  leerNumeroDeFoto: function (buf, cb) { cb({ numero: 'MSKU1234567' }); }, duenoTel: '9095550100' });
function p(fn, body) { return new Promise(function (res, rej) { fn(body, function (e, d) { e ? rej(new Error(e.error)) : res(d); }); }); }
(async function () {
  var tel = '9095550111', pinHash = hash(tel, '1234');
  var c = await p(L.registro, { nombre: 'Prueba Lumper', telefono: tel, pinHash: pinHash, grupo: 'Omar' });
  assert.strictEqual(c.grupo, 'Yiyo'); assert.strictEqual(c.rol, 'lumper');
  assert.ok(db.vl.gruposLumpers.yiyo && db.vl.gruposLumpers.flaco && db.vl.gruposLumpers.terrones, 'grupos base');
  await p(L.login, { telefono: tel, pinHash: pinHash });
  await assert.rejects(p(L.login, { telefono: tel, pinHash: hash(tel, '9999') }), /PIN/);
  var foto = 'data:image/jpeg;base64,' + Buffer.from('foto-prueba').toString('base64');
  var r = await p(L.reportar, { telefono: tel, pinHash: pinHash, fotos: [foto] });
  assert.strictEqual(r.registrados[0].numero, 'MSKU1234567'); assert.strictEqual(r.registrados[0].yaExistia, true);
  var d = await p(L.datos, { telefono: tel, pinHash: pinHash });
  assert.ok(d.contenedores.some(function (x) { return x.numero === 'MSKU1234567'; }), 've su equipo');
  assert.strictEqual(d.finanzas.total, 430, 'finanzas lumper solo equipo semana: 180+160+90');
  assert.strictEqual(d.finanzas.detalle.length, 3, 'detalle finanzas lumper');
  assert.ok(!d.finanzas.detalle.some(function (x) { return x.numero === 'TCLU7654321'; }), 'finanzas no ve otro equipo');
  /* manager Jose Mata en memoria */
  var mt = '9096096706', mh = hash(mt, '4321');
  var mc = await p(L.registro, { nombre: 'Jose Mata', telefono: mt, pinHash: mh, grupo: 'Manager' });
  assert.strictEqual(mc.rol, 'manager');
  var md = await p(L.datos, { telefono: mt, pinHash: mh });
  assert.strictEqual(md.contenedores.length, 4, 'manager ve semana completa');
  assert.strictEqual(md.finanzas.total, 610, 'finanzas manager todos: 430+180');
  assert.strictEqual(md.finanzas.porGrupo.length, 2, 'finanzas por grupo');
  var rep = await p(L.subirReporte, { telefono: mt, pinHash: mh, fotos: [foto], fecha: '2026-12-30' });
  assert.strictEqual(rep.estado, 'pendiente revision'); assert.ok(db.reportesDiarios[rep.id]);
  await assert.rejects(p(L.subirReporte, { telefono: tel, pinHash: pinHash, fotos: [foto] }), /manager/);
  /* admin desactiva */
  var at = '9095550100', ah = hash(at, '0000');
  await p(L.registro, { nombre: 'Admin Prueba', telefono: at, pinHash: ah, grupo: 'Admin' });
  await p(L.desactivar, { telefono: at, pinHash: ah, objetivo: tel, activo: false });
  await assert.rejects(p(L.login, { telefono: tel, pinHash: pinHash }), /desactivada/);
  console.log('probar-lumpers: TODO BIEN (registro/login/grupo/reportar/manager/reporte/desactivar)');
})().catch(function (e) { console.error(e); process.exit(1); });
