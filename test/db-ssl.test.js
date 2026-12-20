// Auditoría 2026-12-19: en producción NODE_ENV no era exactamente "production" y el backend hablaba con Postgres
// por el proxy público de Railway SIN TLS (pg_stat_ssl.ssl = false). El TLS ya no depende de NODE_ENV.
const test = require('node:test');
const assert = require('node:assert/strict');
const { sslFor } = require('../src/db/sslConfig');

test('host público (proxy de Railway) siempre va con TLS, sin importar NODE_ENV', () => {
  for (const NODE_ENV of ['production', 'development', 'prod', undefined]) {
    assert.deepEqual(sslFor('postgresql://u:p@hopper.proxy.rlwy.net:51291/railway', { NODE_ENV }), { rejectUnauthorized: false });
  }
});
test('local y red privada de Railway van sin TLS', () => {
  assert.equal(sslFor('postgresql://localhost:5432/guru_test', {}), false);
  assert.equal(sslFor('postgresql://u:p@127.0.0.1/x', {}), false);
  assert.equal(sslFor('postgresql://u:p@postgres.railway.internal:5432/railway', {}), false);
});
test('PGSSLMODE=disable lo apaga y PGSSLMODE=require lo fuerza', () => {
  assert.equal(sslFor('postgresql://u:p@db.example.com/x', { PGSSLMODE: 'disable' }), false);
  assert.deepEqual(sslFor('postgresql://localhost/x', { PGSSLMODE: 'require' }), { rejectUnauthorized: false });
});
test('una URL que no se puede leer va con TLS (falla cerrado)', () => {
  assert.deepEqual(sslFor('no-es-url', {}), { rejectUnauthorized: false });
});
