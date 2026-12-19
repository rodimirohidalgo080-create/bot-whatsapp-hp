'use strict';
/* ============================================================
   Pagos de Alfredo — lógica pura (sin red ni Firebase)
   ------------------------------------------------------------
   Los préstamos de Alfredo viven en /vl/prestamos (los mismos
   que muestra H&P Connect → Préstamos). Cada préstamo:
     { persona:'Alfredo', monto, diaPago, montoPago,
       totalDevolver, totalPagos, fecha, pagos:{id:{fecha,monto}} }
   - totalPagos = 0  → préstamo abierto (paga montoPago cada mes,
     el capital va aparte; ej. el del día 13).
   - totalDevolver = 0 → sin total cerrado (abierto).
   Este módulo solo decide y formatea; server.js hace las
   lecturas/escrituras en Firebase y manda los mensajes.
   ============================================================ */

var MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio',
  'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];

function sinAcentos(t) {
  var s = String(t || '');
  try { s = s.normalize('NFD').replace(/[̀-ͯ]/g, ''); } catch (e) { /* deja el texto tal cual */ }
  return s;
}

/* Dinero con formato $5,000 */
function fmt(n) {
  var num = Math.round(Number(n) || 0);
  return '$' + String(num).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/* Extrae un monto de un texto: «pago 5000», «$5,000», «5000 pesos»,
   «5,000.00». Devuelve el entero o null. Ignora números chicos
   (<100) para no confundir el día de pago o el nº de préstamo. */
function extraerMonto(texto) {
  var t = sinAcentos(String(texto || '')).toLowerCase();
  var candidatos = [];
  var re = /\$?\s*(\d{1,3}(?:[.,]\d{3})+(?:[.,]\d{2})?|\d{3,7}(?:[.,]\d{2})?)/g;
  var m;
  while ((m = re.exec(t)) !== null) {
    var bruto = m[1].replace(/[.,]\d{2}$/, '');
    var valor = parseInt(bruto.replace(/[.,]/g, ''), 10);
    if (!isNaN(valor) && valor >= 100) {
      candidatos.push({ valor: valor, conSigno: m[0].indexOf('$') >= 0, pos: m.index });
    }
  }
  if (!candidatos.length) return null;
  /* Si hay varios, gana el que trae «$»; si no, el primero. */
  for (var i = 0; i < candidatos.length; i++) if (candidatos[i].conSigno) return candidatos[i].valor;
  return candidatos[0].valor;
}

/* ¿El texto anuncia un pago? («pago 5000», «$5,000», «pago», …) */
function esTextoPago(texto) {
  var t = sinAcentos(String(texto || '')).toLowerCase();
  if (/\bpago\b/.test(t) || /\bdeposito\b/.test(t) || /\btransferencia\b/.test(t)) return true;
  if (extraerMonto(t) !== null && /\$/.test(t)) return true;
  return false;
}

/* Número de préstamo explícito: «prestamo 2», «el 2», o el texto
   completo es solo «1», «2» o «3». Devuelve 1..n o null. */
function extraerNumPrestamo(texto, total) {
  var t = sinAcentos(String(texto || '')).trim().toLowerCase();
  var m = t.match(/prestamo\s*#?\s*(\d)/) || t.match(/^(\d)$/);
  if (!m) return null;
  var n = parseInt(m[1], 10);
  return (n >= 1 && n <= total) ? n : null;
}

/* Convierte el objeto de /vl/prestamos en la lista ordenada de
   préstamos de Alfredo (por fecha de creación), con los totales
   calculados. num = 1, 2, 3… en ese orden. */
function listaPrestamos(prestamosObj) {
  var lista = [];
  if (!prestamosObj) return lista;
  Object.keys(prestamosObj).forEach(function (key) {
    var p = prestamosObj[key];
    if (!p || String(p.persona || '') !== 'Alfredo') return;
    var pagos = [];
    if (p.pagos) {
      Object.keys(p.pagos).forEach(function (pk) {
        var pg = p.pagos[pk] || {};
        pagos.push({ key: pk, fecha: String(pg.fecha || ''), monto: Number(pg.monto) || 0 });
      });
    }
    pagos.sort(function (a, b) { return a.fecha < b.fecha ? -1 : (a.fecha > b.fecha ? 1 : 0); });
    var totalPagado = 0;
    pagos.forEach(function (pg) { totalPagado += pg.monto; });
    var totalPagos = Number(p.totalPagos) || 0;
    var totalDevolver = Number(p.totalDevolver) || 0;
    lista.push({
      key: key,
      monto: Number(p.monto) || 0,
      diaPago: Number(p.diaPago) || 0,
      montoPago: Number(p.montoPago) || 0,
      totalDevolver: totalDevolver,
      totalPagos: totalPagos,
      fecha: String(p.fecha || p.creadoCuando || ''),
      notas: String(p.notas || ''),
      pagos: pagos,
      numPagos: pagos.length,
      totalPagado: totalPagado,
      completo: totalPagos > 0 && pagos.length >= totalPagos,
      restante: totalDevolver > 0 ? Math.max(0, totalDevolver - totalPagado) : null
    });
  });
  lista.sort(function (a, b) {
    if (a.fecha !== b.fecha) return a.fecha < b.fecha ? -1 : 1;
    return a.key < b.key ? -1 : 1;
  });
  lista.forEach(function (p, i) { p.num = i + 1; });
  return lista;
}

/* Decide a qué préstamo(s) va un pago.
   - Con nº explícito válido: va a ese (si no está completo).
   - Si el monto es la cuota exacta de UN solo préstamo: a ese.
   - Si el monto es la SUMA de las cuotas de dos préstamos
     (ej. 6000 + 3500 = 9500, los dos del día 21): a los dos.
   - En cualquier otro caso: { preguntar:true }. */
function decidir(lista, monto, numExplicito) {
  monto = Number(monto) || 0;
  if (!monto || monto < 1) return { error: 'sin monto' };
  if (numExplicito) {
    var p = null;
    lista.forEach(function (x) { if (x.num === numExplicito) p = x; });
    if (!p) return { error: 'no existe el préstamo ' + numExplicito };
    if (p.completo) return { error: 'el préstamo ' + p.num + ' ya está pagado completo' };
    return { acciones: [{ key: p.key, num: p.num, monto: monto }] };
  }
  var abiertos = lista.filter(function (x) { return !x.completo; });
  var exactos = abiertos.filter(function (x) { return x.montoPago === monto; });
  if (exactos.length === 1) return { acciones: [{ key: exactos[0].key, num: exactos[0].num, monto: monto }] };
  if (exactos.length > 1) return { preguntar: true };
  for (var i = 0; i < abiertos.length; i++) {
    for (var j = i + 1; j < abiertos.length; j++) {
      if (abiertos[i].montoPago + abiertos[j].montoPago === monto) {
        return {
          acciones: [
            { key: abiertos[i].key, num: abiertos[i].num, monto: abiertos[i].montoPago },
            { key: abiertos[j].key, num: abiertos[j].num, monto: abiertos[j].montoPago }
          ]
        };
      }
    }
  }
  return { preguntar: true };
}

/* Próxima fecha de pago (AAAA-MM-DD) de un préstamo a partir de
   hoy: el día diaPago de este mes si aún no pasa (y no hay ya un
   pago registrado con esa fecha); si no, el del mes siguiente. */
function proximaFechaPago(p, hoyStr) {
  var partes = String(hoyStr || '').split('-');
  var y = parseInt(partes[0], 10), m = parseInt(partes[1], 10);
  if (!y || !m || !p.diaPago) return '';
  function fechaDe(yy, mm) {
    var dd = Math.min(p.diaPago, 28);
    return yy + '-' + (mm < 10 ? '0' : '') + mm + '-' + (dd < 10 ? '0' : '') + dd;
  }
  var f = fechaDe(y, m);
  var yaPagada = p.pagos.some(function (pg) { return pg.fecha === f; });
  if (f < hoyStr || yaPagada) {
    m++; if (m > 12) { m = 1; y++; }
    f = fechaDe(y, m);
  }
  return f;
}

function fechaBonita(fechaStr) {
  var partes = String(fechaStr || '').split('-');
  if (partes.length !== 3) return String(fechaStr || '');
  var d = parseInt(partes[2], 10), m = parseInt(partes[1], 10);
  if (!d || !m || !MESES[m - 1]) return String(fechaStr || '');
  return d + ' de ' + MESES[m - 1];
}

/* «préstamo 1 · $50,000 · paga $5,000 el día 13» */
function describir(p) {
  var s = 'préstamo ' + p.num + ' · ' + fmt(p.monto);
  if (p.montoPago) s += ' · paga ' + fmt(p.montoPago) + ' el día ' + p.diaPago;
  return s;
}

/* Línea de estado de un préstamo tras registrar (o para el
   resumen): pagos hechos, total pagado, restante y próximo pago. */
function lineaEstado(p, hoyStr) {
  var s = 'préstamo ' + p.num + ': lleva ' + p.numPagos + ' pago' + (p.numPagos === 1 ? '' : 's') +
    ' · pagado ' + fmt(p.totalPagado);
  if (p.totalDevolver > 0) s += ' de ' + fmt(p.totalDevolver) + ' · faltan ' + fmt(p.restante);
  if (p.completo) s += ' · ✅ COMPLETO';
  else if (p.diaPago) s += ' · próximo pago: ' + fechaBonita(proximaFechaPago(p, hoyStr)) + ' (' + fmt(p.montoPago) + ')';
  return s;
}

module.exports = {
  fmt: fmt,
  extraerMonto: extraerMonto,
  esTextoPago: esTextoPago,
  extraerNumPrestamo: extraerNumPrestamo,
  listaPrestamos: listaPrestamos,
  decidir: decidir,
  proximaFechaPago: proximaFechaPago,
  fechaBonita: fechaBonita,
  describir: describir,
  lineaEstado: lineaEstado
};
