// Auditoría 2026-12-19: el nombre del cliente (lo puede dar el propio cliente por WhatsApp), las descripciones y las
process.env.RAILWAY_VOLUME_MOUNT_PATH = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'guru-pdf-'));
// notas entraban sin escapar al HTML que WeasyPrint convierte en PDF. Con <link rel=attachment href=file:///…> se
// podía meter un archivo del servidor en el PDF que se le manda al cliente.
const test = require('node:test');
const assert = require('node:assert/strict');
const { renderInvoiceHTML, WEASY_SCRIPT } = require('../src/documents/generateInvoice');

const EVIL = '<link rel="attachment" href="file:///proc/self/environ"><img src="http://169.254.169.254/">';

test('el HTML del PDF escapa nombre, fecha, descripciones, notas y cupón', () => {
  const html = renderInvoiceHTML({
    clientName: EVIL, date: EVIL, docNumber: 'COT-2026-0001', notes: `${EVIL}\nlínea 2`,
    items: [{ desc: EVIL, cantidad: 1, precio: 100 }], discountType: 'coupon', discountCode: EVIL, discountAmount: 0,
  });
  assert.doesNotMatch(html, /<link rel="attachment"|<img src="http/);
  assert.match(html, /&lt;link rel=&quot;attachment&quot;/);
  assert.match(html, /<br>línea 2/); // los saltos de línea de las notas siguen funcionando
});

test('WeasyPrint solo puede cargar recursos data: (nada de file:, http:, https:)', () => {
  assert.match(WEASY_SCRIPT, /url_fetcher=/);
  assert.match(WEASY_SCRIPT, /allowed_protocols=\['data'\]/);
  assert.match(WEASY_SCRIPT, /startswith\('data:'\)/);
});
