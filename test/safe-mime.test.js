// Auditoría 2026-12-19: el tipo de los archivos de WhatsApp lo declara quien los manda. Si un cliente mandaba un
// "x.pdf" que en realidad es HTML (text/html), el dashboard lo abría en un iframe dentro de su propio origen.
const test = require('node:test');
const assert = require('node:assert/strict');
const { safeMime, safeFilename } = require('../src/utils/safeMime');

test('tipos peligrosos (HTML, SVG, XML, JS) se sirven como binario', () => {
  for (const t of ['text/html', 'image/svg+xml', 'application/xhtml+xml', 'text/xml', 'application/javascript', 'TEXT/HTML; charset=utf-8', '', null]) {
    assert.equal(safeMime(t), 'application/octet-stream', String(t));
  }
});
test('fotos, audios, videos, PDF y documentos de Office pasan tal cual', () => {
  for (const t of ['image/jpeg', 'image/png', 'image/webp', 'audio/ogg', 'audio/mpeg', 'video/mp4', 'application/pdf',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/msword']) {
    assert.equal(safeMime(t), t);
  }
  assert.equal(safeMime('audio/ogg; codecs=opus'), 'audio/ogg; codecs=opus');
});
test('el nombre del archivo no puede romper la cabecera Content-Disposition', () => {
  assert.equal(safeFilename('a"b\r\nSet-Cookie: x.pdf'), 'a_b__Set-Cookie: x.pdf');
  assert.equal(safeFilename(''), 'archivo');
});
