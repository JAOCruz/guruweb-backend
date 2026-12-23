// Leandro (2026-12-23, captura): el permiso de viaje de menor SÍ lo hacemos; solo no se toma si el viaje es en menos
// de 24 h, porque hay que esperar la respuesta de Migración. El bot no debe sonar a que no lo hacemos, y si el
// negocio está cerrado, la razón principal es el cierre.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

test('la guía dice que sí hacemos permisos de menor, con 24 h por la respuesta de Migración', () => {
  const guia = fs.readFileSync('src/agent/guide.md', 'utf8');
  assert.match(guia, /Permiso o salida de menor: sí lo hacemos/);
  assert.match(guia, /respuesta de Migración/);
  assert.match(guia, /no suene a que no lo hacemos/);
  assert.match(guia, /la razón principal es el cierre/);
});
