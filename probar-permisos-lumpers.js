/* Pruebas estáticas: lumpers dentro del mismo H&P Connect.
   Un solo sistema, permisos por rol. No toca datos ni red. */
'use strict';
const fs = require('fs'), path = require('path');
const control = fs.readFileSync(path.join(__dirname, 'control-hp.html'), 'utf8');
const server = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
const stub = fs.readFileSync(path.join(__dirname, 'lumpers.html'), 'utf8');
let ok = 0, mal = 0;
function check(nombre, cond) { if (cond) { ok++; console.log('✅', nombre); } else { mal++; console.log('❌', nombre); } }

check('permisos lumper exactos Hoy/Reportar/Finanzas/Semana',
  control.includes("var PERMISOS_LUMPER = ['hoy', 'reportar', 'finanzas', 'semana']"));
check('puede() restringe lumper a sus permisos',
  control.includes('if (esLumper()) return PERMISOS_LUMPER.indexOf(v) >= 0'));
check('sin Horas/Préstamos/Vacíos/Config/Etiquetas para lumper',
  !/PERMISOS_LUMPER = \[[^\]]*(horas|prestamos|vacios|admin|etiquetas|reloj|muelle|produccion)/.test(control));
check('login/registro en la misma página (Sistema/Lumpers)',
  control.includes("loginModo(\\'lumper\\')") && control.includes('lumperGrupo') && control.includes('lumperPinHash'));
check('al entrar NO va a página aparte', !control.includes("location.href = '/lumpers'"));
check('sesión lumper dentro del sistema', control.includes('function activarSesionLumper') && control.includes("tipo: 'lumper'"));
check('vistas restringidas en el mismo render/nav', control.includes('function lumperVistaHTML()') && control.includes("if (esLumper()) h += lumperVistaHTML()"));
check('reportar cámara/galería', control.includes('accept="image/*" capture="environment"') && control.includes("/api/lumper/reportar"));
check('finanzas 180/160/90', control.includes('$180') && control.includes('$160') && control.includes('$90'));
check('manager sube reportes, lumper no (vista)', control.includes('Subir reporte diario') && control.includes('if (!lumper) {'));
check('lumper no carga datos generales al refrescar',
  control.includes("if (esLumper()) { cargarLumperDatos(false); return; }") &&
  control.includes("if (!sesion || sesion.tipo === 'lumper') return;"));
check('arranque con sesión lumper sin cargarTodo general',
  control.includes('credLumperGuardada') && control.includes("lumperApi('/api/lumper/datos', lumperCred)"));
check('cerrar sesión arriba + limpia hp_lumper',
  control.includes('hp-cerrar-sesion') && control.includes("localStorage.removeItem('hp_lumper')"));
check('/lumpers redirige a /control en server',
  server.includes("res.writeHead(302, { 'Location': '/control' })") && !server.includes('PAGINA_LUMPERS'));
check('lumpers.html es solo redirección', stub.includes('url=/control') && stub.length < 1000);
check('API lumper intacta', server.includes("'/api/lumper/datos': LUMPERS.datos") && server.includes("'/api/lumper/reporte': LUMPERS.subirReporte"));

// Sintaxis de los scripts inline de control-hp.html
const scripts = [...control.matchAll(/<script(?![^>]*src)[^>]*>([\s\S]*?)<\/script>/gi)].map(m => m[1]).filter(x => x.trim());
let sintaxisOk = true;
for (const sc of scripts) { try { new Function(sc); } catch (e) { sintaxisOk = false; console.log('Error sintaxis:', e.message); } }
check('sintaxis JS inline control-hp.html (' + scripts.length + ' scripts)', sintaxisOk);

console.log(mal ? `\n❌ ${mal} fallas, ${ok} bien` : `\nTODO BIEN (${ok} pruebas)`);
process.exit(mal ? 1 : 0);
