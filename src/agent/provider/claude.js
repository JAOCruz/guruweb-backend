function toClaudeMessages(messages) {
  const out = [];
  for (const m of messages) {
    if (m.role === 'user') out.push({ role: 'user', content: m.text || '' });
    else if (m.role === 'assistant') {
      const content = [];
      if (m.text) content.push({ type: 'text', text: m.text });
      for (const tc of m.toolCalls || []) content.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.args || {} });
      if (content.length) out.push({ role: 'assistant', content });
    } else if (m.role === 'tool') {
      const block = { type: 'tool_result', tool_use_id: m.toolCallId, content: JSON.stringify(m.result) };
      const last = out[out.length - 1];
      if (last && last.role === 'user' && Array.isArray(last.content) && last.content[0].type === 'tool_result') last.content.push(block);
      else out.push({ role: 'user', content: [block] });
    }
  }
  return out;
}

// Caché de Anthropic (Jay, 2026-12-01): la guía del bot (src/agent/guide.md) es igual en cada turno y es la mayor
// parte del pedido. Va en su propio bloque marcado con cache_control: Anthropic la guarda unos minutos y la cobra a
// una décima parte (las herramientas, que van antes, entran en el mismo caché). Lo que cambia en cada turno (hora,
// datos del negocio, ficha del cliente) va en otro bloque sin caché. El texto que ve el modelo es el mismo.
function claudeRequest({ system, messages, tools = [] }) {
  const { loadGuide } = require('../context');
  const guide = loadGuide();
  const sys = typeof system === 'string' && system.startsWith(guide) && system.length > guide.length
    ? [{ type: 'text', text: guide, cache_control: { type: 'ephemeral' } }, { type: 'text', text: system.slice(guide.length) }]
    : system;
  return {
    model: process.env.BOT_CLAUDE_MODEL || 'claude-sonnet-5-5',
    system: sys,
    max_tokens: 1024,
    ...(tools.length ? { tools: tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters })) } : {}),
    messages: toClaudeMessages(messages),
  };
}

async function chat({ system, messages, tools = [], timeoutMs }) {
  const { isQuotaError, withTimeout } = require('./index');
  const Anthropic = require('@anthropic-ai/sdk');
  const client = new Anthropic();
  try {
    const res = await withTimeout(client.messages.create(claudeRequest({ system, messages, tools }),
      { timeout: timeoutMs, maxRetries: 0 }), timeoutMs); // el ciclo del agente decide los reintentos
    const blocks = res.content || [];
    const u = res.usage;
    return {
      text: blocks.filter((b) => b.type === 'text').map((b) => b.text).join(''),
      toolCalls: blocks.filter((b) => b.type === 'tool_use').map((b) => ({ id: b.id, name: b.name, args: b.input || {} })),
      ...(u ? { usage: { input: u.input_tokens || 0, output: u.output_tokens || 0,
        cacheRead: u.cache_read_input_tokens || 0, cacheWrite: u.cache_creation_input_tokens || 0 } } : {}),
    };
  } catch (err) {
    if (err.code === 'TIMEOUT') throw err;
    if (isNoCredit(err)) { const e = new Error('Sin saldo en Anthropic'); e.code = 'NO_CREDIT'; throw e; }
    if (isQuotaError(err)) { const e = new Error('Cuota agotada'); e.code = 'QUOTA'; throw e; }
    throw err;
  }
}

// La cuenta de Anthropic sin créditos responde 400 "Your credit balance is too low…"
const isNoCredit = (err) => err?.status === 400 && /credit balance/i.test(`${err.message || ''} ${err.error?.error?.message || ''}`);

// Búsqueda web con la herramienta de servidor de Anthropic. Devuelve { text, sources: [url] }.
async function search({ prompt, timeoutMs = 15000 }) {
  const { isQuotaError, withTimeout } = require('./index');
  const Anthropic = require('@anthropic-ai/sdk');
  const client = new Anthropic();
  try {
    const res = await withTimeout(client.messages.create({
      model: process.env.BOT_CLAUDE_MODEL || 'claude-sonnet-5-5',
      max_tokens: 4000, // el pensamiento y el filtrado dinámico también gastan tokens
      output_config: { effort: 'low' },
      tools: [{ type: 'web_search_20260209', name: 'web_search', max_uses: 3 }],
      messages: [{ role: 'user', content: prompt }],
    }, { timeout: timeoutMs, maxRetries: 0 }), timeoutMs);
    const blocks = res.content || [];
    const sources = [];
    for (const b of blocks) {
      // En un error, content es un objeto (no una lista): se ignora.
      if (b.type === 'web_search_tool_result' && Array.isArray(b.content)) {
        for (const r of b.content) if (r && r.url) sources.push(r.url);
      }
    }
    const text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('');
    if (!/\{/.test(text)) console.error('[Agent] búsqueda sin JSON, stop_reason:', res.stop_reason || 'desconocido');
    return { text, sources };
  } catch (err) {
    if (err.code === 'TIMEOUT') throw err;
    if (isQuotaError(err)) { const e = new Error('Cuota agotada'); e.code = 'QUOTA'; throw e; }
    throw err;
  }
}

module.exports = { chat, search, toClaudeMessages, claudeRequest, isNoCredit };
