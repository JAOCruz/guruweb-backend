// Leandro (2026-12-04, captura): la clienta preguntó «¿Cuál es el precio?» 2 s después de que el bot ya se lo había
// dado (los mensajes se cruzaron) y el bot repitió todo el mensaje. Ahora la guía le pide contestar corto.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

test('la guía pide no repetir el mensaje entero cuando preguntan lo que se acaba de responder', () => {
  const guia = fs.readFileSync('src/agent/guide.md', 'utf8');
  assert.match(guia, /### Si le preguntan lo que acaba de responder/);
  assert.match(guia, /como le comenté arriba/);
});
