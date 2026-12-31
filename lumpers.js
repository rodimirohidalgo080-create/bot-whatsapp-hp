/* Cuentas de lumpers + manager (2026-12-30, orden de Rodimiro).
   Registro directo nombre+telefono+PIN(hasheado en cliente)+grupo.
   Grupos por lider: Yiyo(Omar), Flaco, Terrones precargados; grupo
   nuevo se crea solo. Miembros ven contenedores del equipo.
   Manager Jose Mata: semana completa + subir reportes Daily Load.
   Admin (dueno): todo + desactivar cuentas.
   Datos: /vl/cuentasLumpers, /vl/gruposLumpers, /vl/contenedores,
   /fotosVL (mismos del bot), /reportesDiarios + /fotosReportes. */
'use strict';
var crypto = require('crypto');
var GRUPOS_BASE = ['Yiyo', 'Flaco', 'Terrones'];
var MANAGERS = { '9096096706': 'Jose Mata', '9096095635': 'Jose Mata' };
/* Tarifas lumpers (orden Rodimiro 2026-12-30): descarga $180,
   carga Floor $160, Mixta $90. Pallet sale de /vl/config/pagosLumpers
   si esta configurado; si no, queda fuera (sin monto). */
var TARIFAS = { Descarga: 180, Floor: 160, Mixta: 90 };
function finanzasDe(lista, sem, pl) {
  var tarifas = { Descarga: TARIFAS.Descarga, Floor: TARIFAS.Floor, Mixta: TARIFAS.Mixta };
  var pallet = parseFloat(pl && pl.Pallet) || 0;
  if (pallet > 0) tarifas.Pallet = pallet;
  var detalle = [], total = 0, conteo = {}, porGrupo = {};
  lista.forEach(function (x) {
    if (!(x.fecha >= sem.desde && x.fecha <= sem.hasta)) return;
    var tipo = x.operacion === 'Carga' ? (x.tipoCarga || 'Carga sin tipo') : 'Descarga';
    var monto = tarifas.hasOwnProperty(tipo) ? tarifas[tipo] : null;
    if (monto != null) { total += monto; conteo[tipo] = (conteo[tipo] || 0) + 1; }
    var g = x.grupo || 'Sin grupo';
    if (!porGrupo[g]) porGrupo[g] = { grupo: g, total: 0, registros: 0 };
    porGrupo[g].registros++; if (monto != null) porGrupo[g].total += monto;
    detalle.push({ numero: x.numero, fecha: x.fecha, tipo: tipo, monto: monto, grupo: g, lumper: x.lumper || '' });
  });
  return { semana: sem, tarifas: tarifas, total: total, conteo: conteo, detalle: detalle,
    porGrupo: Object.keys(porGrupo).map(function (k) { return porGrupo[k]; }).sort(function (a, b) { return b.total - a.total; }) };
}

function digitos(t) { return String(t || '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, ''); }
function slug(g) { return String(g || '').trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''); }
function grupoCanon(g) {
  var s = slug(g);
  if (s === 'omar' || s === 'yiyo') return 'Yiyo';
  if (s === 'flaco' || s === 'luis-flaco') return 'Flaco';
  if (s === 'terrones') return 'Terrones';
  return String(g || '').trim().replace(/\s+/g, ' ');
}
function hashFoto(dataUrl) { return crypto.createHash('sha256').update(String(dataUrl)).digest('hex'); }
function semana(fechaHoy) { /* lunes..domingo de la semana de fechaHoy */
  var d = new Date(fechaHoy + 'T12:00:00Z'); var dia = (d.getUTCDay() + 6) % 7;
  var lun = new Date(d.getTime() - dia * 864e5), dom = new Date(lun.getTime() + 6 * 864e5);
  return { desde: lun.toISOString().slice(0, 10), hasta: dom.toISOString().slice(0, 10) };
}

function crear(dep) {
  var fb = dep.fb, leerNumeroDeFoto = dep.leerNumeroDeFoto, hoyLA = dep.hoyLA;
  var normalizarNumero = dep.normalizarNumero, extraerContenedor = dep.extraerContenedor;
  var extraerCargaTexto = dep.extraerCargaTexto, duenoTel = digitos(dep.duenoTel || '');

  function rolDe(tel, cuenta) {
    if (duenoTel && tel === duenoTel) return 'admin';
    if (MANAGERS[tel]) return 'manager';
    return (cuenta && cuenta.rol) || 'lumper';
  }
  function auth(body, cb) {
    var tel = digitos(body && body.telefono);
    if (tel.length !== 10 || !body.pinHash) { cb({ error: 'Telefono o PIN invalido' }); return; }
    fb('GET', '/vl/cuentasLumpers/' + tel, null, function (e, s, c) {
      if (e || !c) { cb({ error: 'Cuenta no encontrada, registrate primero' }); return; }
      if (c.pinHash !== body.pinHash) { cb({ error: 'PIN incorrecto' }); return; }
      if (c.activo === false) { cb({ error: 'Cuenta desactivada, habla con Rodimiro' }); return; }
      c.telefono = tel; c.rol = rolDe(tel, c); cb(null, c);
    });
  }
  function asegurarGrupos(cb) {
    fb('GET', '/vl/gruposLumpers', null, function (e, s, g) {
      g = g || {}; var faltan = GRUPOS_BASE.filter(function (n) { return !g[slug(n)]; });
      if (!faltan.length) { cb(g); return; }
      var patch = {}; faltan.forEach(function (n) { patch[slug(n)] = { nombre: n, creado: Date.now() }; });
      fb('PATCH', '/vl/gruposLumpers', patch, function () { faltan.forEach(function (n) { g[slug(n)] = patch[slug(n)]; }); cb(g); });
    });
  }

  function registro(body, cb) {
    var tel = digitos(body.telefono), nombre = String(body.nombre || '').trim().replace(/\s+/g, ' ');
    var grupo = grupoCanon(body.grupo);
    if (tel.length !== 10) return cb({ error: 'Telefono de 10 digitos' });
    if (nombre.length < 2) return cb({ error: 'Escribe tu nombre' });
    if (!grupo) return cb({ error: 'Escribe tu grupo (Yiyo, Flaco, Terrones...)' });
    if (!/^[a-f0-9]{64}$/.test(body.pinHash || '')) return cb({ error: 'PIN invalido' });
    fb('GET', '/vl/cuentasLumpers/' + tel, null, function (e, s, existe) {
      if (existe) return cb({ error: 'Ese telefono ya esta registrado, inicia sesion' });
      var cuenta = { nombre: MANAGERS[tel] || nombre, telefono: tel, pinHash: body.pinHash, grupo: grupo, grupoSlug: slug(grupo), companeros: {}, activo: true, rol: rolDe(tel, null), creado: Date.now() };
      asegurarGrupos(function () {
        var patch = {}; patch[slug(grupo)] = { nombre: grupo, creado: Date.now() };
        fb('PATCH', '/vl/gruposLumpers', patch, function () {
          fb('PUT', '/vl/cuentasLumpers/' + tel, cuenta, function (e2) {
            if (e2) return cb({ error: 'No se pudo guardar, intenta de nuevo' });
            /* mismo nombre en mapa del bot: sus fotos de WhatsApp salen con su nombre */
            var mapa = {}; mapa['whatsapp:+1' + tel] = cuenta.nombre;
            fb('PATCH', '/vl/config/lumpers', mapa, function () { cb(null, publica(cuenta)); });
          });
        });
      });
    });
  }
  function publica(c) { return { nombre: c.nombre, telefono: c.telefono, grupo: c.grupo, rol: c.rol, companeros: c.companeros || {} }; }

  function datos(body, cb) {
    auth(body, function (err, c) {
      if (err) return cb(err);
      asegurarGrupos(function (grupos) {
        fb('GET', '/vl/cuentasLumpers', null, function (e2, s2, cuentas) {
          cuentas = cuentas || {};
          fb('GET', '/vl/contenedores', null, function (e3, s3, conts) {
            conts = conts || {}; var hoy = hoyLA(), sem = semana(hoy);
            var equipo = {}; /* telefonos y nombres visibles */
            Object.keys(cuentas).forEach(function (t) {
              var u = cuentas[t];
              if (c.rol !== 'lumper' || t === c.telefono || u.grupoSlug === c.grupoSlug || (c.companeros && c.companeros[t])) equipo[t] = u;
            });
            var nombresEquipo = {}; Object.keys(equipo).forEach(function (t) { nombresEquipo[String(equipo[t].nombre || '').toLowerCase()] = true; });
            var lista = [];
            Object.keys(conts).forEach(function (id) {
              var x = conts[id]; if (!x || !x.numero) return;
              var enSemana = x.fecha >= sem.desde && x.fecha <= sem.hasta;
              var mio = digitos(x.telefono || '') === c.telefono || String(x.lumper || '').toLowerCase() === String(c.nombre).toLowerCase();
              var deEquipo = mio || nombresEquipo[String(x.lumper || '').toLowerCase()] || (x.grupoSlug && x.grupoSlug === c.grupoSlug) || !!equipo[digitos(x.telefono || '')];
              if (c.rol === 'lumper' ? deEquipo : enSemana) lista.push(Object.assign({ id: id }, x));
            });
            lista.sort(function (a, b) { return String(b.fecha).localeCompare(String(a.fecha)) || (b.creado || 0) - (a.creado || 0); });
            var salida = { cuenta: publica(c), grupos: Object.keys(grupos).map(function (k) { return grupos[k].nombre; }).sort(), semana: sem, hoyFecha: hoy, contenedores: lista.slice(0, 400) };
            /* Hoy: reportados hoy por su equipo (manager/admin: todos),
               con hasta 3 fotos ligadas por registro, ligero en chafitas. */
            salida.hoy = lista.filter(function (x) { return x.fecha === hoy; }).slice(0, 100).map(function (x) {
              return { id: x.id, numero: x.numero, operacion: x.operacion || 'Descarga', puerta: x.puerta || '', tipoCarga: x.tipoCarga || '', destino: x.destino || '', fecha: x.fecha, creado: x.creado || 0, lumper: x.lumper || '', grupo: x.grupo || '', numFotos: x.numFotos || 0, fotosIds: Object.keys(x.fotos || {}), fotos: [] };
            });
            var pendientesHoy = salida.hoy.length;
            function trasHoy() {
            fb('GET', '/vl/config/pagosLumpers', null, function (e5, s5, pl) {
            salida.finanzas = finanzasDe(lista, sem, pl || {});
            if (c.rol !== 'lumper') {
              salida.cuentas = Object.keys(cuentas).map(function (t) { var u = cuentas[t]; return { nombre: u.nombre, telefono: t, grupo: u.grupo, rol: rolDe(t, u), activo: u.activo !== false }; });
              fb('GET', '/reportesDiarios', null, function (e4, s4, reps) {
                reps = reps || {};
                salida.reportes = Object.keys(reps).map(function (id) { return Object.assign({ id: id }, reps[id]); }).sort(function (a, b) { return (b.ts || 0) - (a.ts || 0); }).slice(0, 60);
                cb(null, salida);
              });
            } else cb(null, salida);
            });
            }
            if (!pendientesHoy) trasHoy();
            else salida.hoy.forEach(function (h) {
              fb('GET', '/fotosVL/' + h.numero, null, function (e6, s6, fotos) {
                fotos = fotos || {};
                var ids = h.fotosIds.length ? h.fotosIds : Object.keys(fotos);
                h.fotos = ids.slice(0, 3).map(function (id) { return fotos[id] && fotos[id].data; }).filter(Boolean);
                delete h.fotosIds;
                if (--pendientesHoy === 0) trasHoy();
              });
            });
          });
        });
      });
    });
  }

  function agregarCompanero(body, cb) {
    auth(body, function (err, c) {
      if (err) return cb(err);
      var tel = digitos(body.companeroTelefono), nombre = String(body.companeroNombre || '').trim();
      if (tel.length !== 10) return cb({ error: 'Telefono del companero de 10 digitos' });
      fb('GET', '/vl/cuentasLumpers/' + tel, null, function (e, s, u) {
        var comp = c.companeros || {}; comp[tel] = (u && u.nombre) || nombre || tel;
        fb('PATCH', '/vl/cuentasLumpers/' + c.telefono, { companeros: comp }, function () { cb(null, { companeros: comp }); });
      });
    });
  }

  /* Reportar con fotos: OCR foto por foto (mismo lector del bot).
     Un numero = todas sus fotos; varios = cada uno las suyas; sin
     numero = error pidiendo numero (no se pega a otro). */
  function reportar(body, cb) {
    auth(body, function (err, c) {
      if (err) return cb(err);
      var fotos = (body.fotos || []).filter(function (f) { return typeof f === 'string' && f.indexOf('data:image') === 0; }).slice(0, 10);
      if (!fotos.length) return cb({ error: 'Sube al menos una foto' });
      var numeroTexto = extraerContenedor(body.numero || '') || extraerCargaTexto(body.numero || '');
      var resultados = [], i = 0;
      (function siguiente() {
        if (i >= fotos.length) return agrupar();
        var dataUrl = fotos[i++], buf;
        try { buf = Buffer.from(dataUrl.split(',').pop(), 'base64'); } catch (e) { buf = null; }
        if (!buf || !buf.length) { resultados.push({ dataUrl: dataUrl, res: null }); return siguiente(); }
        leerNumeroDeFoto(buf, function (res) { resultados.push({ dataUrl: dataUrl, res: res || null }); siguiente(); });
      })();
      function numeroDe(r) { return r.res && (r.res.numero || (r.res.carga && r.res.carga.numero)); }
      function agrupar() {
        var grupos = {};
        resultados.forEach(function (r) { var n = numeroTexto || numeroDe(r); if (n) (grupos[n] = grupos[n] || []).push(r); });
        var numeros = Object.keys(grupos);
        if (!numeros.length) return cb({ error: 'No pude leer el numero en las fotos. Escribe el numero de contenedor o carga y vuelve a subirlas.' });
        if (!numeroTexto && numeros.length === 1) grupos[numeros[0]] = resultados; /* candado junto a su numero */
        var hechos = [], q = numeros.length;
        numeros.forEach(function (n) {
          var rs = grupos[n], carga = null;
          rs.forEach(function (r) { if (r.res && r.res.carga) carga = r.res.carga; });
          guardarRegistro(c, n, rs.map(function (r) { return r.dataUrl; }), carga, body.puerta, function (res) {
            hechos.push(res); if (--q === 0) cb(null, { registrados: hechos });
          });
        });
      }
    });
  }

  function guardarRegistro(c, numero, dataUrls, carga, puerta, cb) {
    numero = normalizarNumero(numero) || numero;
    var operacion = carga || /LD$/.test(numero) ? 'Carga' : 'Descarga';
    fb('GET', '/fotosVL/' + numero, null, function (e, s, existentes) {
      var hashes = {}; Object.keys(existentes || {}).forEach(function (id) { if (existentes[id].hash) hashes[existentes[id].hash] = true; });
      var ids = [], nuevas = dataUrls.filter(function (d) { var h = hashFoto(d); if (hashes[h]) return false; hashes[h] = true; return true; });
      var q = nuevas.length;
      function trasFotos() {
        fb('GET', '/vl/contenedores', null, function (e2, s2, conts) {
          conts = conts || {}; var hoy = hoyLA(), idEx = null;
          Object.keys(conts).forEach(function (id) { var x = conts[id]; if (x && x.fecha === hoy && normalizarNumero(x.numero) === numero && (x.operacion || 'Descarga') === operacion) idEx = id; });
          function terminar(id, actual) {
            var fotosMap = (actual && actual.fotos) || {}; ids.forEach(function (id2) { fotosMap[id2] = true; });
            var cambios = { fotos: fotosMap, numFotos: Object.keys(fotosMap).length, lumper: c.nombre, telefono: c.telefono, grupo: c.grupo, grupoSlug: c.grupoSlug };
            if (puerta) cambios.puerta = String(puerta);
            if (carga) { if (carga.tipo) cambios.tipoCarga = carga.tipo; if (carga.destino) cambios.destino = carga.destino; }
            fb('PATCH', '/vl/contenedores/' + id, cambios, function () { cb({ numero: numero, operacion: operacion, fotosNuevas: ids.length, totalFotos: cambios.numFotos, yaExistia: !!actual }); });
          }
          if (idEx) terminar(idEx, conts[idEx]);
          else fb('POST', '/vl/contenedores', { numero: numero, fecha: hoy, operacion: operacion, estado: 'Reportado', lumper: c.nombre, creadoPor: c.nombre, telefono: c.telefono, grupo: c.grupo, grupoSlug: c.grupoSlug, puerta: puerta ? String(puerta) : '', tipoCarga: (carga && carga.tipo) || '', destino: (carga && carga.destino) || '', notas: 'Reportado desde el sistema (lumpers)', creado: Date.now(), fotos: {}, numFotos: 0 }, function (e3, s3, r) { terminar(r && r.name, null); });
        });
      }
      if (!q) return trasFotos();
      nuevas.forEach(function (d) {
        fb('POST', '/fotosVL/' + numero, { ts: Date.now(), from: 'sistema:+1' + c.telefono, data: d, hash: hashFoto(d) }, function (e4, s4, r) { if (r && r.name) ids.push(r.name); if (--q === 0) trasFotos(); });
      });
    });
  }

  function subirReporte(body, cb) {
    auth(body, function (err, c) {
      if (err) return cb(err);
      if (c.rol === 'lumper') return cb({ error: 'Solo el manager sube reportes' });
      var fotos = (body.fotos || []).filter(function (f) { return typeof f === 'string' && f.indexOf('data:image') === 0; }).slice(0, 10);
      if (!fotos.length) return cb({ error: 'Sube la foto de la hoja' });
      var fecha = /^\d{4}-\d{2}-\d{2}$/.test(body.fecha || '') ? body.fecha : hoyLA();
      fb('POST', '/reportesDiarios', { fecha: fecha, subidoPor: c.nombre, telefono: c.telefono, ts: Date.now(), estado: 'pendiente revision', anomalias: [] }, function (e, s, r) {
        if (!r || !r.name) return cb({ error: 'No se pudo guardar el reporte' });
        var id = r.name, ids = [], q = fotos.length;
        fotos.forEach(function (d) {
          fb('POST', '/fotosReportes/' + id, { ts: Date.now(), from: 'sistema:+1' + c.telefono, data: d, hash: hashFoto(d) }, function (e2, s2, r2) {
            if (r2 && r2.name) ids.push(r2.name);
            if (--q === 0) { var m = {}; ids.forEach(function (x) { m[x] = true; }); fb('PATCH', '/reportesDiarios/' + id, { fotos: m, numFotos: ids.length }, function () { cb(null, { id: id, fecha: fecha, fotos: ids.length, estado: 'pendiente revision' }); }); }
          });
        });
      });
    });
  }

  function desactivar(body, cb) {
    auth(body, function (err, c) {
      if (err) return cb(err);
      if (c.rol !== 'admin') return cb({ error: 'Solo Rodimiro desactiva cuentas' });
      var tel = digitos(body.objetivo);
      fb('PATCH', '/vl/cuentasLumpers/' + tel, { activo: body.activo !== false }, function () { cb(null, { telefono: tel, activo: body.activo !== false }); });
    });
  }

  return { registro: registro, login: function (b, cb) { auth(b, function (e, c) { cb(e, e ? null : publica(c)); }); }, datos: datos, reportar: reportar, subirReporte: subirReporte, agregarCompanero: agregarCompanero, desactivar: desactivar, _digitos: digitos, _grupoCanon: grupoCanon, _semana: semana };
}
module.exports = { crear: crear, digitos: digitos, grupoCanon: grupoCanon, semana: semana };
