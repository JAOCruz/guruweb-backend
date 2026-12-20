// TLS hacia Postgres según el host, no según NODE_ENV (auditoría 2026-12-19: en producción NODE_ENV no era
// "production" y el backend hablaba con el proxy público de Railway sin cifrar).
// - localhost y la red privada de Railway (*.railway.internal, ya cifrada): sin TLS.
// - Cualquier otro host (p. ej. el proxy público *.proxy.rlwy.net): con TLS. Railway usa un certificado propio,
//   por eso rejectUnauthorized: false (cifra el tráfico; no fija el certificado).
// - PGSSLMODE=disable lo apaga; require/verify-* lo fuerza.
const LOCAL = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const ON = { rejectUnauthorized: false };

function sslFor(url, env = process.env) {
  const mode = String(env.PGSSLMODE || '').toLowerCase();
  if (mode === 'disable') return false;
  if (['require', 'verify-ca', 'verify-full'].includes(mode)) return { ...ON };
  let host;
  try { host = new URL(url).hostname.toLowerCase(); } catch { return { ...ON }; }
  if (LOCAL.has(host) || host.endsWith('.railway.internal')) return false;
  return { ...ON };
}

module.exports = { sslFor };
