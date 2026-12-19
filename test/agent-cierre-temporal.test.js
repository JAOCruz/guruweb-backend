// Leandro (2026-12-19): el negocio cierra por vacaciones; mientras dure, nada cuenta como "abierto"
// (bot, seguimientos, traspasos urgentes y avisos de chats sin atender usan isOpen).
const test = require('node:test');
const assert = require('node:assert/strict');
const { isOpen, cierreActivo } = require('../src/agent/businessInfo');

const H = { dias: [1, 2, 3, 4, 5], abre: '09:00', cierra: '18:00', zona: 'America/Santo_Domingo' };
const C = { desde: '2026-12-18', hasta: '2027-01-04', motivo: 'vacaciones de Navidad' };
const at = (iso) => new Date(iso);

test('durante el cierre, un martes a las 10:00 está cerrado', () => {
  assert.equal(isOpen(at('2026-12-22T14:00:00Z'), H, C), false);
  assert.equal(isOpen(at('2026-12-22T14:00:00Z'), H), true); // sin cierre, abierto
});
test('el último día del cierre (lunes 4 de enero) sigue cerrado; el martes 5 abre', () => {
  assert.equal(isOpen(at('2027-01-04T14:00:00Z'), H, C), false);
  assert.equal(isOpen(at('2027-01-05T14:00:00Z'), H, C), true);
});
test('el cierre se evalúa en hora de RD (el 4 de enero a las 23:00 RD ya es 5 en UTC)', () => {
  assert.ok(cierreActivo(at('2027-01-05T03:00:00Z'), C));
  assert.ok(!cierreActivo(at('2027-01-05T04:30:00Z'), C));
});
test('un cierre vacío o mal escrito no cierra nada', () => {
  assert.equal(cierreActivo(at('2026-12-22T14:00:00Z'), null), null);
  assert.equal(cierreActivo(at('2026-12-22T14:00:00Z'), { desde: 'x', hasta: '2027-01-04' }), null);
  assert.equal(isOpen(at('2026-12-22T14:00:00Z'), H, {}), true);
});

test('el mensaje de espera del traspaso avisa cuándo reabre durante el cierre, y queda igual fuera de él', () => {
  const { mensajeEspera } = require('../src/agent/tools/handoff');
  const info = { horario: H, cierre_temporal: C, mensaje_espera: 'Un miembro del equipo se comunicará con usted.' };
  const durante = mensajeEspera(info, at('2026-12-22T14:00:00Z'));
  assert.match(durante, /^Un miembro del equipo se comunicará con usted\.\n\n/);
  assert.match(durante, /estamos cerrados por vacaciones de Navidad y reabrimos el martes 5 de enero/);
  assert.equal(mensajeEspera(info, at('2027-01-05T14:00:00Z')), 'Un miembro del equipo se comunicará con usted.');
});

test('la migración del cierre de Navidad deja del 18 de diciembre al 4 de enero', () => {
  const sql = require('node:fs').readFileSync('migrations/20261219_cierre_navidad.sql', 'utf8');
  const valor = JSON.parse(sql.match(/'(\{.*\})'::jsonb/)[1]);
  assert.deepEqual(valor, { desde: '2026-12-18', hasta: '2027-01-04', motivo: 'vacaciones de Navidad' });
  assert.equal(cierreActivo(at('2027-01-04T14:00:00Z'), valor).reabre, '2027-01-05');
});
