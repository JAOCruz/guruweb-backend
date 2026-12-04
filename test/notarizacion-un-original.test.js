// Leandro (2026-12-04, captura): «CORREGIR que solo es 1 solo original que entregamos». El bot decía que notarizar un
// documento (RD$700) "incluye hasta 2 originales o copias". Ahora: 1 original; cada original adicional es un duplicado.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { pool, runSqlFile } = require('./helpers/db');
const { createAgentSchema } = require('./helpers/agentDb');
const { calculatePrice } = require('../src/models/servicePricing');

const NAME = 'Notarización de Documento (solo notarizar)';

test.before(async () => {
  await createAgentSchema();
  await pool.query('ALTER TABLE service_catalog ADD COLUMN IF NOT EXISTS fojas INT, ADD COLUMN IF NOT EXISTS foja_tipo TEXT');
  await pool.query(`INSERT INTO service_categories (name) VALUES ('Notarización')`);
  await runSqlFile('migrations/20261127_notarizacion_documento.sql');
  await runSqlFile('migrations/20261204_notarizacion_un_original.sql');
  await runSqlFile('migrations/20261204_notarizacion_un_original.sql'); // idempotente
});
test.after(() => pool.end());

test('notarizar un documento incluye 1 solo original; el segundo es un duplicado', async () => {
  const s = (await pool.query('SELECT * FROM service_catalog WHERE name = $1', [NAME])).rows[0];
  const texto = [s.incluye, s.reglas, s.descripcion].join(' ');
  assert.doesNotMatch(texto, /2 originales|más de 2/i);
  assert.match(s.incluye, /1 original/);
  assert.match(s.reglas, /cada original adicional/i);
  assert.equal(calculatePrice(s).total, 700);
  assert.equal(calculatePrice(s, { duplicados: 1 }).total, 1200);
});

test('la guía del bot ya no dice "hasta 2 originales o copias"', () => {
  const guia = fs.readFileSync('src/agent/guide.md', 'utf8');
  assert.doesNotMatch(guia, /hasta 2 originales o copias/i);
  assert.doesNotMatch(guia, /lo que pase de 2/i);
});
