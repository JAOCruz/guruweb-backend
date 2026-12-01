const test = require('node:test');
const assert = require('node:assert/strict');
const { createFakeProvider, getProvider, setFakeProvider, isQuotaError } = require('../src/agent/provider');
const { toGeminiContents, toGeminiSchema } = require('../src/agent/provider/gemini');
const { toClaudeMessages } = require('../src/agent/provider/claude');

const convo = [
  { role: 'user', text: 'hola' },
  { role: 'assistant', toolCalls: [{ id: 'a', name: 'x', args: { q: 1 } }] },
  { role: 'tool', toolCallId: 'a', name: 'x', result: { ok: true } },
];

test('fake devuelve los pasos en orden y guarda lo que recibió', async () => {
  const p = createFakeProvider([{ toolCalls: [{ id: '1', name: 'buscar_servicio', args: { consulta: 'acto de venta' } }] }, { text: 'Listo' }]);
  assert.equal((await p.chat({ system: 's', messages: [], tools: [] })).toolCalls[0].name, 'buscar_servicio');
  assert.equal((await p.chat({ system: 's', messages: [], tools: [] })).text, 'Listo');
  assert.equal(p.calls.length, 2);
});

test('fake acepta funciones como paso y falla si se acaba el guion', async () => {
  const p = createFakeProvider([(m) => ({ text: `n=${m.length}` })]);
  assert.equal((await p.chat({ messages: [1, 2] })).text, 'n=2');
  await assert.rejects(() => p.chat({ messages: [] }));
});

test('setFakeProvider / getProvider("fake")', async () => {
  const p = createFakeProvider([{ text: 'x' }]);
  setFakeProvider(p);
  assert.equal(getProvider('fake'), p);
  assert.throws(() => getProvider('nope'));
});

test('gemini: toGeminiContents convierte una llamada y su resultado', () => {
  const c = toGeminiContents(convo);
  assert.deepEqual(c.map((m) => m.role), ['user', 'model', 'function']);
  assert.deepEqual(c[2].parts[0].functionResponse, { name: 'x', response: { ok: true } });
  assert.deepEqual(c[1].parts[0].functionCall, { name: 'x', args: { q: 1 } });
});

test('gemini: un resultado que no es un objeto plano se envuelve en { result }', () => {
  const mk = (result) => toGeminiContents([{ role: 'tool', toolCallId: 'a', name: 'x', result }])[0].parts[0].functionResponse.response;
  assert.deepEqual(mk([1, 2]), { result: [1, 2] });
  assert.deepEqual(mk('texto'), { result: 'texto' });
  assert.deepEqual(mk(null), { result: null });
  assert.deepEqual(mk({ ok: true }), { ok: true });
});

test('gemini: toGeminiSchema pone los tipos en mayúsculas, también los anidados', () => {
  assert.equal(toGeminiSchema({ type: 'object', properties: { a: { type: 'array', items: { type: 'string' } } } }).properties.a.items.type, 'STRING');
});

test('claude: toClaudeMessages agrupa el tool_result en un mensaje user', () => {
  const m = toClaudeMessages(convo);
  assert.deepEqual(m.map((x) => x.role), ['user', 'assistant', 'user']);
  assert.equal(m[2].content[0].type, 'tool_result');
  assert.equal(m[2].content[0].tool_use_id, 'a');
  assert.equal(m[1].content[0].type, 'tool_use');
});

test('isQuotaError reconoce 429 y RESOURCE_EXHAUSTED', () => {
  assert.equal(isQuotaError({ status: 429 }), true);
  assert.equal(isQuotaError(new Error('RESOURCE_EXHAUSTED: quota')), true);
  assert.equal(isQuotaError(new Error('timeout')), false);
});

test('fake sin search no tiene el método; con search lo expone', async () => {
  assert.equal(createFakeProvider([]).search, undefined);
  const p = createFakeProvider([], { search: async () => ({ text: 'x', sources: [] }) });
  assert.equal((await p.search({ prompt: 'a' })).text, 'x');
});

test('gemini y claude exponen search', () => {
  assert.equal(typeof getProvider('gemini').search, 'function');
  assert.equal(typeof getProvider('claude').search, 'function');
});

// Sin BOT_AI_PROVIDER: Claude si hay clave de Anthropic (producción no tenía la variable y usaba Gemini, que se
// quedaba sin cuota; Jay, 2026-10-31). BOT_AI_PROVIDER sigue mandando.
test('proveedor por defecto: Claude con clave de Anthropic, Gemini sin ella, y la variable manda', () => {
  const keep = { p: process.env.BOT_AI_PROVIDER, k: process.env.ANTHROPIC_API_KEY };
  try {
    delete process.env.BOT_AI_PROVIDER;
    process.env.ANTHROPIC_API_KEY = 'x';
    assert.equal(getProvider().name, 'claude');
    delete process.env.ANTHROPIC_API_KEY;
    assert.equal(getProvider().name, 'gemini');
    process.env.ANTHROPIC_API_KEY = 'x';
    process.env.BOT_AI_PROVIDER = 'gemini';
    assert.equal(getProvider().name, 'gemini');
  } finally {
    if (keep.p === undefined) delete process.env.BOT_AI_PROVIDER; else process.env.BOT_AI_PROVIDER = keep.p;
    if (keep.k === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = keep.k;
  }
});

// Caché de Anthropic (Jay, 2026-12-01): la guía del bot es igual en cada turno; se marca para que Anthropic la guarde y
// la cobre a una décima parte. La parte que cambia (hora, ficha del cliente) va aparte, sin caché.
test('claude: la guía va en un bloque con caché y lo que cambia va aparte', () => {
  const { claudeRequest } = require('../src/agent/provider/claude');
  const { loadGuide } = require('../src/agent/context');
  const system = `${loadGuide()}\n\n---\n\n## Datos del negocio\n\nAhora: lunes`;
  const req = claudeRequest({ system, messages: convo, tools: [{ name: 'x', description: 'd', parameters: { type: 'object', properties: {} } }] });
  assert.equal(req.system.length, 2);
  assert.equal(req.system[0].text, loadGuide());
  assert.deepEqual(req.system[0].cache_control, { type: 'ephemeral' });
  assert.match(req.system[1].text, /Ahora: lunes/);
  assert.equal(req.system[1].cache_control, undefined);
  assert.equal(req.system.map((b) => b.text).join(''), system, 'el texto que ve el modelo no cambia');
  assert.equal(req.tools[0].name, 'x');
});

test('claude: un system que no empieza con la guía (resúmenes) va completo, sin caché', () => {
  const { claudeRequest } = require('../src/agent/provider/claude');
  const req = claudeRequest({ system: 'Resuma la conversación', messages: convo });
  assert.equal(req.system, 'Resuma la conversación');
  assert.equal(req.tools, undefined);
});
