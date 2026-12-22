// Jay (2026-12-22, captura): una clienta pidió "un notario de allá" y el bot no aclaró que los notarios con los que
// trabajamos son del Distrito Nacional. Si necesita otra jurisdicción, el equipo lo confirma.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

test('la guía aclara que los notarios son del Distrito Nacional y que otra jurisdicción la confirma el equipo', () => {
  const guia = fs.readFileSync('src/agent/guide.md', 'utf8');
  assert.match(guia, /notarios del \*\*Distrito Nacional\*\*/);
  assert.match(guia, /otra jurisdicción/);
  assert.match(guia, /\*\*Notario de otra jurisdicción\*\*/);
});
