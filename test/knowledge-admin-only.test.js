// Auditoría 2026-12-19: cualquier usuario con sesión podía reescribir los temas legales que usa el bot.
const { pool, resetDb } = require('./helpers/db');
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const cookieParser = require('cookie-parser');
const { generateToken } = require('../src/middleware/auth');

let server, base, tok = {};
test.before(async () => {
  await resetDb();
  await pool.query(`INSERT INTO users (username, email, password_hash, name, role) VALUES
    ('admin','admin@x.com','x','Admin','admin'), ('hengi','hengi@x.com','x','Hengi','digitador')`);
  for (const u of (await pool.query('SELECT id, username, email, role FROM users')).rows) tok[u.username] = generateToken(u);
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/dashboard', require('../src/routes/dashboard'));
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => { server.close(); await pool.end(); });

const put = (who, key) => fetch(`${base}/api/dashboard/knowledge/topics/${key}`, {
  method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok[who]}` },
  body: JSON.stringify({ title: 'cambiado' }),
});

test('un digitador no puede cambiar los temas del bot; el admin sí llega a la ruta', async () => {
  const LEGAL_TOPICS = require('../src/knowledge/legalTopics');
  const key = Object.keys(LEGAL_TOPICS)[0];
  const before = LEGAL_TOPICS[key].title;
  assert.equal((await put('hengi', key)).status, 403);
  assert.equal(LEGAL_TOPICS[key].title, before);
  assert.notEqual((await put('admin', 'no-existe')).status, 403);
});
