// Sitios que pueden usar la API con sesión. El backend de prueba (Railway, entorno dev) agrega su dashboard con
// ALLOWED_ORIGINS sin tocar la lista fija de producción (Jay, 2026-11-26).
const test = require('node:test');
const assert = require('node:assert/strict');
const { allowedOrigins } = require('../src/utils/corsOrigins');

test('sin ALLOWED_ORIGINS queda la lista fija de producción', () => {
  const list = allowedOrigins({});
  assert.ok(list.includes('https://guruweb-dashboard-prod.netlify.app'));
  assert.ok(!list.includes('https://guru-dashboard-prueba.netlify.app'));
});

test('ALLOWED_ORIGINS agrega sitios separados por coma, sin espacios ni barra final', () => {
  const list = allowedOrigins({ ALLOWED_ORIGINS: ' https://guru-dashboard-prueba.netlify.app/ , https://otro.example.com,' });
  assert.ok(list.includes('https://guru-dashboard-prueba.netlify.app'));
  assert.ok(list.includes('https://otro.example.com'));
  assert.ok(list.includes('https://guruweb-dashboard-prod.netlify.app'));
  assert.ok(!list.includes(''));
});

// Auditoría 2026-12-19: con NODE_ENV distinto de "production" el backend aceptaba CORS con credenciales de cualquier
// origen (probado en prod: Origin https://evil.example → access-control-allow-origin reflejado). Ahora solo la lista.
const { corsOriginCheck } = require('../src/utils/corsOrigins');
const check = (origin, env) => new Promise((resolve) => corsOriginCheck(env)(origin, (err, ok) => resolve(err ? 'error' : ok)));

test('un origen ajeno se rechaza aunque NODE_ENV no sea "production"', async () => {
  for (const NODE_ENV of ['production', 'development', 'prod', undefined]) {
    assert.equal(await check('https://evil.example', { NODE_ENV }), 'error');
  }
});
test('el dashboard, la landing y los de ALLOWED_ORIGINS pasan; sin Origin (curl, webhooks) también', async () => {
  assert.equal(await check('https://guruweb-dashboard-prod.netlify.app', {}), true);
  assert.equal(await check('https://gurusolucionesrd.com', {}), true);
  assert.equal(await check('https://prueba.netlify.app', { ALLOWED_ORIGINS: 'https://prueba.netlify.app/' }), true);
  assert.equal(await check(undefined, {}), true);
});
