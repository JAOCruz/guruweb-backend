// Leandro (2026-12-19): el contrato de alquiler sencillo se cotizó con «2 originales» y 1 foja. Es 1 original y 2 fojas.
const test = require('node:test');
const assert = require('node:assert/strict');
const { pool, runSqlFile } = require('./helpers/db');
const { createAgentSchema } = require('./helpers/agentDb');

const SENC = 'Contrato de Alquiler - Vivienda (Sencillo)';
const VEH = 'Contrato de Renta - Vehículo';

test.before(async () => {
  await createAgentSchema();
  await pool.query(`ALTER TABLE service_catalog ADD COLUMN IF NOT EXISTS fojas INT, ADD COLUMN IF NOT EXISTS foja_tipo TEXT,
    ADD COLUMN IF NOT EXISTS reglas TEXT, ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ`);
  await pool.query(`INSERT INTO service_catalog (name, fojas, foja_tipo, reglas) VALUES
    ($1, 1, 'legal_simple', 'Algo. Incluye 2 originales; cada original adicional o duplicado se cobra aparte.'),
    ($2, 1, 'legal_simple', 'Incluye 1 original; cada original adicional o duplicado se cobra aparte.')`, [SENC, VEH]);
  await runSqlFile('migrations/20261219_alquiler_1_original_2_fojas.sql');
  await runSqlFile('migrations/20261219_alquiler_1_original_2_fojas.sql'); // idempotente
});
test.after(() => pool.end());

test('ningún servicio dice "2 originales" y el alquiler sencillo tiene 2 fojas', async () => {
  const { rows } = await pool.query('SELECT name, fojas, reglas FROM service_catalog WHERE name = ANY($1)', [[SENC, VEH]]);
  const by = Object.fromEntries(rows.map((r) => [r.name, r]));
  assert.match(by[SENC].reglas, /^Algo\. Incluye 1 original;/);
  assert.equal(by[SENC].fojas, 2);
  assert.equal(by[VEH].fojas, 1); // otros contratos no cambian
  assert.equal((await pool.query(`SELECT count(*)::int n FROM service_catalog WHERE reglas LIKE '%2 originales%'`)).rows[0].n, 0);
});

test('la guía ya no dice que los alquileres sencillos traen 2 originales', () => {
  const g = require('node:fs').readFileSync('src/agent/guide.md', 'utf8');
  assert.doesNotMatch(g, /traen 2/i);
  assert.match(g, /cada documento viene con \*\*1 original\*\*/);
});
