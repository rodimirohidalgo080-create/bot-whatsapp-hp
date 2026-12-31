/* Pruebas del rescate por tanda (arreglo 2026-12-30).
   Caso real: 13850LD 12:39 y 13866LD 15:23 estacionadas,
   13870LD 17:41 registrado: las viejas NO se deben pegar. */
'use strict';
var R = require('./rescate-fotos');
var fallos = 0;
function ok(c, t) { console.log((c ? '  ✔ ' : '  ✘ FALLO: ') + t); if (!c) fallos++; }
var MIN = 60 * 1000;
var ahora = Date.now();

console.log('== Tanda vieja no se pega (caso 13870LD) ==');
var viejas = [
  { pid: 'a', ts: ahora - 302 * MIN }, /* 12:39 */
  { pid: 'b', ts: ahora - 299 * MIN }, /* 12:41 */
  { pid: 'c', ts: ahora - 138 * MIN }, /* 15:23 */
  { pid: 'd', ts: ahora - 137 * MIN }  /* 15:24 */
];
ok(R.seleccionarTanda(viejas, ahora).length === 0, 'pendientes de hace horas: no se rescata ninguna');

console.log('== Tanda fresca sí se pega ==');
var fresca = [
  { pid: 'a', ts: ahora - 10 * MIN },
  { pid: 'b', ts: ahora - 8 * MIN },
  { pid: 'c', ts: ahora - 2 * MIN }
];
ok(R.seleccionarTanda(fresca, ahora).length === 3, 'grupo reciente con huecos cortos: se rescatan las 3');

console.log('== Hueco grande corta la tanda ==');
var mixta = [
  { pid: 'vieja', ts: ahora - 180 * MIN },
  { pid: 'a', ts: ahora - 6 * MIN },
  { pid: 'b', ts: ahora - 1 * MIN }
];
var sel = R.seleccionarTanda(mixta, ahora);
ok(sel.length === 2 && sel[0].pid === 'a', 'solo el grupo nuevo, la vieja queda estacionada');

console.log('== Cadena larga de la misma tanda ==');
var cadena = [];
for (var i = 0; i < 6; i++) cadena.push({ pid: 'p' + i, ts: ahora - (50 - i * 10) * MIN });
ok(R.seleccionarTanda(cadena, ahora).length === 6, 'huecos de 10 min encadenan aunque la primera sea de hace 50 min');

console.log('== Número distinto no se pega ==');
ok(!R.puedeRescatar({ carga: { numero: '13850LD' } }, '13870LD'), 'foto con 13850LD no entra a 13870LD');
ok(!R.puedeRescatar({ numero: 'MATU4598914' }, 'TEMU8138250'), 'foto MATU no entra a TEMU');
ok(R.puedeRescatar({ carga: { numero: '13870LD' } }, '13870LD'), 'mismo número sí entra');
ok(R.puedeRescatar(null, '13870LD'), 'foto sin número legible (puerta/candado) sí entra');
ok(R.puedeRescatar({}, '13870LD'), 'OCR sin número sí entra');

console.log(fallos ? ('\n' + fallos + ' FALLO(S)') : '\nTodo bien ✔');
process.exit(fallos ? 1 : 0);
