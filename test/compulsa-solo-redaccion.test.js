// Leandro (2026-12-01): la compulsa la notariza el mismo notario que instrumentó el acto original, así que nosotros
// solo ofrecemos la redacción. El bot pide el documento completo antes de cotizar.
const test = require('node:test');
const assert = require('node:assert/strict');
const { pool, runSqlFile } = require('./helpers/db');
const { createAgentSchema } = require('./helpers/agentDb');
const { calculatePrice } = require('../src/models/servicePricing');

const MIG = 'migrations/20261201_compulsa_solo_redaccion.sql';

test.before(async () => {
  await createAgentSchema();
  await pool.query(`INSERT INTO service_categories (name) VALUES ('Notarización')`);
  await pool.query(`INSERT INTO service_catalog (name, category_id, digitacion_price, notarizacion_price, notarizacion, active, reglas, incluye)
    VALUES ('Compulsa Notarial', 1, 250, 800, 'obligatoria', true, 'Es un acto auténtico: lleva firma y sello de un abogado notario.', 'Redacción y notarización de la compulsa del documento registrado.')`);
  await pool.query(`INSERT INTO tramites (nombre, alias, pasos, preguntas_obligatorias, reglas) VALUES ('Compulsa', ARRAY['compulsa'],
    $1::jsonb, ARRAY['¿El abogado notario es suyo o usa el nuestro?', '¿Para cuándo lo necesita?'], 'El impuesto de legalización se paga aparte.')`,
    [JSON.stringify([{ orden: 1, servicio: null, preguntas: [], descripcion: 'Documento registrado.' },
      { orden: 2, servicio: 'Compulsa Notarial', preguntas: ['¿El abogado notario es suyo o usa el nuestro?'], descripcion: 'Redacción y notarización de la compulsa.' }])]);
  await runSqlFile(MIG);
  await runSqlFile(MIG); // idempotente
});
test.after(() => pool.end());

test('la compulsa se cotiza solo con la redacción y explica por qué no se notariza aquí', async () => {
  const s = (await pool.query(`SELECT * FROM service_catalog WHERE name = 'Compulsa Notarial'`)).rows[0];
  assert.equal(calculatePrice(s).total, 250);
  assert.equal(s.notarizacion, 'no_aplica');
  assert.match(s.incluye, /solo la redacción/i);
  assert.match(s.reglas, /mismo notario que instrumentó el acto original/);
  assert.match(s.reglas, /documento completo/);
  assert.equal((s.reglas.match(/mismo notario/g) || []).length, 1, 'no se repite al correr dos veces');
});

test('el trámite de compulsa ya no pregunta por nuestro notario', async () => {
  const t = (await pool.query(`SELECT * FROM tramites WHERE nombre = 'Compulsa'`)).rows[0];
  const texto = JSON.stringify(t.pasos) + t.preguntas_obligatorias.join(' ') + t.reglas;
  assert.doesNotMatch(texto, /usa el nuestro/);
  assert.match(t.reglas, /mismo notario que instrumentó el acto original/);
  assert.match(JSON.stringify(t.pasos), /Solo la redacción/);
  assert.ok(t.preguntas_obligatorias.some((p) => /documento completo/.test(p)));
});
