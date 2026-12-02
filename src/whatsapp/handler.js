const Message = require('../models/Message');
const Client = require('../models/Client');
const ClientMedia = require('../models/ClientMedia');
const Notification = require('../models/Notification');
const { saveMediaFromMessage } = require('./mediaService');
const { routeMessage, AI_DEFERRED } = require('../conversation/router');
const { getQuotaBackoffRemaining } = require('../llm/generate');
const { load: loadSettings, save: saveSettings } = require('./botSettings');
const config = require('../config');
const pool = require('../db/pool');
// El agente (src/agent): responde los chats que engineFor marca como 'agent'. Su AI_DEFERRED es el
// mismo valor que el del router, así que un solo chequeo sirve para los dos motores.
const { respond: agentRespond, runSerial } = require('../agent/agent');
const { engineFor } = require('../agent/engine');
const { notifyUrgentAfterHandoff, URGENT_ACK } = require('../agent/tools/handoff');
const { botForzadoApagado } = require('./forzarApagado');

// ── Per-phone message buffer (debounce for multi-image bursts) ──
// When a user sends multiple images at once, WhatsApp fires them as separate
// message events within ~1s. We buffer them and process as one logical turn.
// Motor viejo: 3 s después del último mensaje.
// Chats del agente (engineFor === 'agent'): 4 s después del último mensaje, y cada mensaje (texto, foto,
// documento o audio) reinicia la espera; pero el lote nunca espera más de 15 s desde su primer mensaje:
// al llegar al tope se procesa aunque sigan llegando mensajes (los que lleguen después abren otro lote).
// Así el bot recibe todo lo que el cliente manda de golpe y responde una sola vez. Antes eran 8 y 30 s
// (Jay, 2026-10-31: bajar la espera). En Railway: BOT_ESPERA_MS y BOT_ESPERA_MAX_MS.
const MESSAGE_BUFFER_MS = 3000;
const AGENT_BUFFER_MS = 4000;
const AGENT_BUFFER_MAX_MS = 15000;
const msFromEnv = (name, fallback) => {
  const raw = String(process.env[name] ?? '').trim();
  if (!raw) return fallback; // vacía: como si no estuviera
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};
const phoneBuffers = new Map(); // phone → { messages: [], timer, sock, firstAt }

let batchProcessorOverride = null; // solo pruebas: reemplaza processBatch para ver los lotes sin correr el motor
function _setBatchProcessor(fn) { batchProcessorOverride = typeof fn === 'function' ? fn : null; }

// Cuánto espera el lote de este teléfono después del mensaje que acaba de llegar.
function bufferDelayMs(phone, buf) {
  if (engineFor(phone) !== 'agent') return MESSAGE_BUFFER_MS;
  const wait = msFromEnv('BOT_ESPERA_MS', AGENT_BUFFER_MS);
  const max = msFromEnv('BOT_ESPERA_MAX_MS', AGENT_BUFFER_MAX_MS);
  return Math.max(0, Math.min(wait, buf.firstAt + max - Date.now()));
}

// Lotes del agente que ya salieron del buffer y no han terminado (análisis de medios + turno + entrega).
// Mientras haya uno, el lote siguiente de ese teléfono no se cierra: lo que el cliente mande mientras el bot
// piensa se junta y se responde una sola vez al terminar (captura de Leandro, 2026-12-01: 4 mensajes en un minuto).
const agentInFlight = new Map(); // phone → número de lotes en curso
const BUSY_RECHECK_MS = 1000;

// Mensajes del cliente que llegaron y todavía se descargan (audio, foto, documento): mientras tanto el lote no se
// cierra, para no contestar solo lo primero y luego otra vez (chat de Kelvin, Leandro 2026-12-02). Tope de 30 s.
const incoming = new Map(); // phone → { n, since }
const INCOMING_MAX_MS = 30000;
function startIncoming(phone) {
  const cur = incoming.get(phone) || { n: 0, since: Date.now() };
  cur.n += 1;
  incoming.set(phone, cur);
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    const c = incoming.get(phone);
    if (!c) return;
    c.n -= 1;
    if (c.n <= 0) incoming.delete(phone);
  };
}
function isIncoming(phone) {
  const c = incoming.get(phone);
  return !!c && Date.now() - c.since < INCOMING_MAX_MS;
}

function bufferMessage(phone, payload, sock) {
  if (!phoneBuffers.has(phone)) {
    phoneBuffers.set(phone, { messages: [], timer: null, sock, firstAt: Date.now() });
  }
  const buf = phoneBuffers.get(phone);
  buf.messages.push(payload);
  buf.sock = sock;
  if (buf.timer) clearTimeout(buf.timer);
  buf.timer = setTimeout(() => flushBuffer(phone), bufferDelayMs(phone, buf));
}

function flushBuffer(phone) {
  const buf = phoneBuffers.get(phone);
  if (!buf) return;
  const agent = engineFor(phone) === 'agent';
  if (agent && (agentInFlight.get(phone) || 0) > 0) {
    buf.timer = setTimeout(() => flushBuffer(phone), BUSY_RECHECK_MS); // el bot sigue pensando: seguir juntando
    return;
  }
  if (agent && isIncoming(phone)) {
    buf.timer = setTimeout(() => flushBuffer(phone), BUSY_RECHECK_MS); // algo del cliente todavía se descarga
    return;
  }
  const batch = buf.messages.splice(0);
  phoneBuffers.delete(phone);
  if (!batch.length) return;
  if (agent) agentInFlight.set(phone, (agentInFlight.get(phone) || 0) + 1);
  let run;
  try {
    run = Promise.resolve((batchProcessorOverride || processBatch)(phone, batch, buf.sock));
  } catch (err) {
    run = Promise.reject(err);
  }
  run
    .catch((err) => console.error('[WA] Batch processing error:', err.message))
    .finally(() => {
      if (!agent) return;
      const n = (agentInFlight.get(phone) || 1) - 1;
      if (n > 0) agentInFlight.set(phone, n); else agentInFlight.delete(phone);
    });
}

// ¿El cliente mandó algo que todavía espera en el buffer?
const hasBuffered = (phone) => (phoneBuffers.get(phone)?.messages.length || 0) > 0 || isIncoming(phone);

// Devuelve un lote al principio del buffer (su respuesta se descartó porque el cliente siguió escribiendo).
function requeueBatch(phone, batch, sock) {
  if (!phoneBuffers.has(phone)) phoneBuffers.set(phone, { messages: [], timer: null, sock, firstAt: Date.now() });
  const buf = phoneBuffers.get(phone);
  buf.messages.unshift(...batch);
  if (!buf.timer) buf.timer = setTimeout(() => flushBuffer(phone), bufferDelayMs(phone, buf));
}

// Solo pruebas: saca lo que espera en el buffer de un teléfono (sin procesarlo).
function _takeBuffered(phone) {
  const buf = phoneBuffers.get(phone);
  if (!buf) return [];
  if (buf.timer) clearTimeout(buf.timer);
  phoneBuffers.delete(phone);
  return buf.messages;
}

// ── AI quota-backoff retry queue ──
// When the AI is temporarily rate-limited by Google, we do NOT answer with the
// robotic error fallback. We hold the message (with its context) and retry once
// the AI is available again, so the client still gets a proper answer.
const OLD_MS = 23 * 3600 * 1000; // inbound older than this when it arrives is saved with status 'old'
const pendingAIRetries = new Map(); // phone → { text, savedMedia, media, remoteJid, sock, client, attempts, timer }
const MAX_AI_RETRY_ATTEMPTS = 6; // ~3 min total before giving up gracefully
let aiRetryDelayOverrideMs = null; // solo pruebas: acorta la espera del reintento

function _setAIRetryDelayMs(ms) {
  aiRetryDelayOverrideMs = typeof ms === 'number' && ms >= 0 ? ms : null;
}

// Envía la respuesta del agente y la guarda; devuelve el id del mensaje guardado para ligar las
// herramientas del turno (respond lo hace dentro del candado del teléfono).
// Si el chat dejó de ser del bot mientras el turno corría (un empleado lo tomó, pausa, cambio de modo) no se
// manda nada; salvo que fue este mismo turno el que lo pasó a una persona: su mensaje de espera sí va.
// Si el cliente mandó algo más mientras el bot pensaba, la respuesta no sale (contestaría algo ya viejo): se marca
// state.dropped y processBatchNow devuelve el lote a la cola para responder todo junto. No aplica si el turno ya
// creó algo (repetirlo lo duplicaría) ni al mensaje de un traspaso.
function agentDeliver(sock, remoteJid, phone, state = {}) {
  return async (text, { handoff = false, wrote = false } = {}) => {
    if (!handoff && !shouldBotRespond(phone)) {
      console.log(`[WA] Agent reply dropped — bot no longer responding to ${phone}`);
      return null;
    }
    if (!handoff && !wrote && hasBuffered(phone)) {
      console.log(`[WA] Agent reply dropped — ${phone} wrote again while the bot was thinking`);
      state.dropped = true;
      return null;
    }
    await sock.sendMessage(remoteJid, { text });
    // Se busca el cliente de nuevo: una herramienta pudo registrarlo durante el turno.
    const client = await Client.findByPhone(phone);
    const row = await Message.create({ phone, clientId: client?.id || null, direction: 'outbound', content: text });
    return row?.id || null;
  };
}

// Opciones comunes de respond para un chat del agente.
function agentOpts(phone, media, sock, remoteJid, state) {
  return { media: media || [], shouldRun: () => shouldBotRespond(phone), deliver: agentDeliver(sock, remoteJid, phone, state) };
}

// `media`: los medios del lote (solo el agente los usa; el motor viejo recibe `savedMedia`).
// `cutoff`: corte del lote para el agente (ver inboundCutoff); con lotes unidos se queda el mayor.
function scheduleAIRetry(phone, text, savedMedia, remoteJid, sock, client, media = null, cutoff = null, attempts = 0) {
  const backoffMs = getQuotaBackoffRemaining() || 30000;
  const delayMs = aiRetryDelayOverrideMs ?? backoffMs + 5000; // small safety margin past the backoff

  const existing = pendingAIRetries.get(phone);
  if (existing) {
    // Merge consecutive messages from the same person into one pending turn
    existing.text = `${existing.text} ${text}`.trim();
    if (savedMedia) existing.savedMedia = savedMedia;
    if (media && media.length) existing.media = [...(existing.media || []), ...media];
    if (cutoff != null) existing.cutoff = existing.cutoff == null ? cutoff : Math.max(existing.cutoff, cutoff);
    clearTimeout(existing.timer);
  }
  const entry = existing || { text, savedMedia, media, remoteJid, sock, client, attempts, cutoff };

  entry.timer = setTimeout(async () => {
    pendingAIRetries.delete(phone);
    entry.attempts++;
    // Safety: only reply if the bot is still active for this chat (not paused/manual since)
    if (!shouldBotRespond(phone)) {
      console.log(`[WA] AI retry cancelled — bot no longer responding to ${phone}`);
      return;
    }
    try {
      const syntheticMsg = { key: { remoteJid: entry.remoteJid } };
      const agent = engineFor(phone) === 'agent';
      const response = agent
        ? await agentRespond(phone, entry.text, { ...agentOpts(phone, entry.media, entry.sock, entry.remoteJid), cutoff: entry.cutoff ?? null })
        : await routeMessage(phone, entry.text, syntheticMsg, entry.savedMedia);
      if (response && response !== AI_DEFERRED) {
        // El agente ya entregó (deliver); el motor viejo se envía aquí.
        if (!agent) await sendResponse(entry.sock, entry.remoteJid, response, syntheticMsg, phone, entry.client);
      } else if (response === AI_DEFERRED && entry.attempts < MAX_AI_RETRY_ATTEMPTS) {
        scheduleAIRetry(phone, entry.text, entry.savedMedia, entry.remoteJid, entry.sock, entry.client, entry.media, entry.cutoff, entry.attempts);
      } else if (response === AI_DEFERRED) {
        // Exhausted retries — graceful message instead of the robotic fallback
        await sendResponse(entry.sock, entry.remoteJid,
          '🦉 Estamos procesando varias solicitudes en este momento. Un miembro de nuestro equipo le atenderá en breve, gracias por su paciencia.',
          syntheticMsg, phone, entry.client ?? await Client.findByPhone(phone));
      }
    } catch (err) {
      console.error('[WA] AI retry error:', err.message);
    }
  }, delayMs);

  pendingAIRetries.set(phone, entry);
  console.log(`[WA] AI backoff — message from ${phone} deferred, retry in ${Math.round(delayMs / 1000)}s`);
}

// Numbers that are ALWAYS manual (bot never auto-responds).
// Loaded from env and hard-coded defaults. These cannot be switched to bot mode.
const ALWAYS_MANUAL_PHONES = new Set([
  ...(process.env.ALWAYS_MANUAL_PHONES || '').split(',').map(p => p.trim()).filter(Boolean),
  '8099310419',
  '8095029792',
]);

// Load persisted settings on startup (async)
if (botForzadoApagado()) console.warn('[WA] BOT_FORZAR_APAGADO activo: el bot no le escribirá a ningún cliente');
let botActive = true;
let botMode = 'all';
let assignmentMode = 'automatic';
const enabledPhones = new Set();
const manualPhones = new Set();

(async function initSettings() {
  try {
    const saved = await loadSettings();
    botActive = saved.botActive;
    botMode = saved.botMode;
    assignmentMode = saved.assignmentMode || 'automatic';
    (saved.enabledPhones || []).forEach(p => enabledPhones.add(p));
    (saved.manualPhones || []).forEach(p => manualPhones.add(p));
    // Ensure always-manual numbers stay manual even if persisted state says otherwise
    ALWAYS_MANUAL_PHONES.forEach(p => manualPhones.add(p));
    // "selected" with nobody enabled is kept on purpose: it is how the bot is tested with
    // chosen chats only. Switching it back to "all" on a restart answered every client.
    if (botMode === 'selected' && enabledPhones.size === 0) {
      console.warn('[WA] Mode "selected" with no enabled chats — the bot answers nobody until one is enabled');
    }
    console.log(`[WA] Bot state restored: active=${botActive}, mode=${botMode}, assignment=${assignmentMode}, enabled=${enabledPhones.size}, manual=${manualPhones.size}, alwaysManual=${ALWAYS_MANUAL_PHONES.size}`);
  } catch (err) {
    console.error('[WA] Failed to load settings:', err.message);
  }
})();

// Strip @s.whatsapp.net or @lid suffixes from phone numbers
function normalizePhone(phone) {
  return phone.replace(/@s\.whatsapp\.net$|@lid$/g, '');
}

// Saves run one after the other, each with the state at that moment: two quick clicks
// can't land in the wrong order and leave the older state saved
let persistChain = Promise.resolve();
function persist() {
  persistChain = persistChain.then(async () => {
    try {
      await saveSettings({
        botActive,
        botMode,
        assignmentMode,
        enabledPhones: [...enabledPhones],
        manualPhones: [...manualPhones],
      });
    } catch (err) {
      console.error('[WA] Failed to persist settings:', err.message);
    }
  });
  return persistChain;
}

function setBotActive(active) {
  if (botForzadoApagado()) {
    console.warn('[WA] BOT_FORZAR_APAGADO está activo: el interruptor del bot no cambia nada');
    return;
  }
  botActive = active;
  console.log(`[WA] Bot ${active ? 'RESUMED' : 'PAUSED'}`);
  persist().catch(() => {});
}

function isBotActive() {
  return botActive && !botForzadoApagado();
}

function setBotMode(mode) {
  if (mode !== 'all' && mode !== 'selected') return;
  botMode = mode;
  enabledPhones.clear();
  console.log(`[WA] Bot mode set to: ${mode} (enabled list cleared)`);
  persist().catch(() => {});
}

function getBotMode() {
  return botMode;
}

function setAssignmentMode(mode) {
  if (mode !== 'manual' && mode !== 'automatic') return;
  assignmentMode = mode;
  console.log(`[WA] Assignment mode set to: ${mode}`);
  persist().catch(() => {});
}

function getAssignmentMode() {
  return assignmentMode;
}

// --- Chat enable/disable (selected mode) ---

function setChatEnabled(phone, enabled) {
  const clean = normalizePhone(phone);
  if (enabled) {
    enabledPhones.add(clean);
  } else {
    enabledPhones.delete(clean);
  }
  console.log(`[WA] Phone ${clean}: chat ${enabled ? 'ENABLED' : 'DISABLED'}`);
  persist().catch(() => {});
}

function isChatEnabled(phone) {
  if (botMode === 'all') return true;
  return enabledPhones.has(normalizePhone(phone));
}

function getEnabledPhones() {
  return [...enabledPhones];
}

// --- Manual mode (agent takeover) ---

// Cuando un chat vuelve al bot se olvida el traspaso del agente (wa_bot_state `handoff:<phone>`), para que
// un "urgente" posterior no avise como si el chat siguiera pasado a una persona. Sin teléfono: todos.
// En segundo plano: las funciones de estado son síncronas y un fallo aquí no debe frenar nada. Como el DELETE
// puede llegar a la base después de un traspaso nuevo, solo borra los traspasos anteriores a `at` (la hora
// en que se devolvió el chat): uno más reciente se conserva.
function clearHandoffState(phone = null, at = new Date()) {
  const ts = (at instanceof Date ? at : new Date(at)).toISOString();
  const older = `COALESCE((value->>'at')::timestamptz, '-infinity'::timestamptz) < $1::timestamptz`;
  const q = phone
    ? pool.query(`DELETE FROM wa_bot_state WHERE key = $2 AND ${older}`, [ts, `handoff:${phone}`])
    : pool.query(`DELETE FROM wa_bot_state WHERE key LIKE 'handoff:%' AND ${older}`, [ts]);
  q.catch((err) => console.error(`[WA] Could not clear handoff state${phone ? ` for ${phone}` : ''}:`, err.code || err.name || 'error'));
}

function setManualMode(phone, manual) {
  const clean = normalizePhone(phone);
  if (!manual && ALWAYS_MANUAL_PHONES.has(clean)) {
    console.log(`[WA] Phone ${clean} is always manual — cannot switch to bot mode`);
    return;
  }
  if (manual) {
    manualPhones.add(clean);
  } else {
    manualPhones.delete(clean);
    clearHandoffState(clean, new Date());
  }
  console.log(`[WA] Phone ${clean}: ${manual ? 'MANUAL (agent)' : 'BOT mode'}`);
  persist().catch(() => {});
}

function isManualMode(phone) {
  return manualPhones.has(normalizePhone(phone));
}

function getManualPhones() {
  return [...manualPhones];
}

function clearManualPhones() {
  const count = manualPhones.size;
  manualPhones.clear();
  clearHandoffState(null, new Date());
  console.log(`[WA] Cleared ${count} manual phones — bot will respond to all chats`);
  persist().catch(() => {});
}

// The chat's own switch (the 🤖 button): everything except the global pause
function chatBotOn(phone) {
  if (botForzadoApagado()) return false;
  const clean = normalizePhone(phone);
  if (clean.endsWith('@g.us')) return false;
  if (botMode === 'selected' && !enabledPhones.has(clean)) return false;
  if (manualPhones.has(clean)) return false;
  if (ALWAYS_MANUAL_PHONES.has(clean)) return false;
  return true;
}

// The 🤖 button of a chat. In "selected" it enables/disables that chat (enabling also ends an
// agent takeover); in "all" it is the agent takeover. → whether the bot is now on for the chat
function toggleChatBot(phone) {
  if (botForzadoApagado()) return false; // no cambia lo guardado de este chat
  const on = chatBotOn(phone);
  if (botMode === 'selected') {
    if (on) {
      setChatEnabled(phone, false);
    } else {
      setChatEnabled(phone, true);
      if (isManualMode(phone)) setManualMode(phone, false);
    }
  } else {
    setManualMode(phone, on);
  }
  return chatBotOn(phone);
}

// Determine if bot should respond to a specific phone
function shouldBotRespond(phone) {
  if (botForzadoApagado()) return false;
  const clean = normalizePhone(phone);
  // Groups are always manual (bot never responds)
  if (clean.endsWith('@g.us')) return false;
  if (!botActive) return false;
  if (botMode === 'selected' && !enabledPhones.has(clean)) return false;
  if (manualPhones.has(clean)) return false;
  if (ALWAYS_MANUAL_PHONES.has(clean)) return false;
  return true;
}

/**
 * Send a response to a WhatsApp JID and log it to the DB.
 * @returns {Promise<object|null>} the saved outbound message row (null if sending or saving failed)
 */
async function sendResponse(sock, remoteJid, response, msg, phone, client) {
  try {
    let logContent = typeof response === 'string' ? response : response.text || String(response);
    // Always send plain text — Baileys interactive list messages don't render
    // on personal WhatsApp accounts (button never shows). Plain text with
    // numbered emoji options works universally on all WA versions/devices.
    await sock.sendMessage(remoteJid, { text: logContent });
    return await Message.create({
      phone,
      clientId: client?.id || null,
      direction: 'outbound',
      content: logContent,
    });
  } catch (err) {
    console.error('[WA] Error sending response:', err.message);
    return null;
  }
}

// Solo pruebas: reemplaza transcribeAudio/analyzeDocument (y salta el chequeo de config.gemini.enabled).
let mediaAnalysisOverride = null;
function _setMediaAnalysis(fns) { mediaAnalysisOverride = fns || null; }

// Corte del lote: id del último inbound guardado de este teléfono al cerrar el lote. Lo que se guarde después
// es de otro lote y se responde en su propio turno (no entra al contexto de este). Sin tabla o sin filas: null.
async function inboundCutoff(phone) {
  try {
    const { rows } = await pool.query(`SELECT max(id) AS id FROM messages WHERE phone = $1 AND direction = 'inbound'`, [phone]);
    return rows[0]?.id ?? null;
  } catch (err) {
    console.error(`[WA] Could not read batch cutoff for ${phone}:`, err.code || err.name || 'error');
    return null;
  }
}

/**
 * Process a batch of messages from the same phone as one logical turn.
 * Merges text, collects all media, processes together.
 * Chats del agente: el lote completo (análisis de medios, aviso de "urgente" y turno) corre dentro del candado
 * del teléfono, en orden de llegada: un lote de texto no se responde antes que el lote de la foto que llegó
 * primero. El corte se toma al cerrar el lote, antes de esperar el turno. El motor viejo no cambia.
 */
async function processBatch(phone, batch, sock) {
  if (engineFor(phone) !== 'agent') return processBatchNow(phone, batch, sock, { agent: false });
  // La consulta del corte sale ahora (al cerrar el lote) pero la cola se toma de inmediato, en el mismo tick:
  // así dos lotes seguidos quedan en orden de llegada aunque sus consultas terminen en otro orden.
  const cutoff = inboundCutoff(phone);
  return runSerial(phone, async () => processBatchNow(phone, batch, sock, { agent: true, cutoff: await cutoff }));
}

async function processBatchNow(phone, batch, sock, { agent, cutoff = null }) {
  // Merge all text parts
  const textParts = batch.map(b => b.text).filter(Boolean);
  let combinedText = textParts.join(' ').trim();

  // Collect all saved media items
  const allMedia = batch.map(b => b.savedMedia).filter(Boolean);

  // Use the first message object for routing context (jid, etc.)
  const firstMsg = batch[0].msg;
  const remoteJid = firstMsg.key.remoteJid;

  if (allMedia.length > 0) {
    console.log(`[WA] Processing batch for ${phone}: ${textParts.length} text msgs + ${allMedia.length} media items`);
  }

  // Run Gemini analysis on ALL media in parallel now that the buffer window is closed.
  // Only when the bot will answer this batch: with the bot off (or the chat in manual) the AI reads nothing on its
  // own, to save quota; if the bot takes the chat later, leer_documento reads the file when it needs it.
  const willRespond = batch[0].willRespond;
  if (willRespond && (mediaAnalysisOverride || config.gemini.enabled) && allMedia.length > 0) {
    try {
      const { transcribeAudio, analyzeDocument } = mediaAnalysisOverride || require('../llm/mediaAnalysis');
      await Promise.all(allMedia.map(async (media) => {
        try {
          if (media.analyzed) { // lote devuelto a la cola: ya se analizó y se guardó
            if (media.transcription) combinedText = combinedText ? `${combinedText} ${media.transcription}` : media.transcription;
            return;
          }
          if (media.media_type === 'audio') {
            const transcription = await transcribeAudio(media.file_path, media.mime_type);
            if (transcription) {
              console.log(`[WA] Voice note transcribed:\n${transcription}`);
              media.transcription = transcription;
              // Audio transcription becomes the combined text
              combinedText = combinedText ? `${combinedText} ${transcription}` : transcription;
            }
          } else if (['image', 'document'].includes(media.media_type)) {
            const analysis = await analyzeDocument(media.file_path, media.mime_type, media.media_type);
            if (analysis) media.analysis = analysis;
          }
        } catch (err) {
          console.error(`[WA] Media analysis error for ${media.file_path}:`, err.message);
        }
      }));

      // Persist each analysis/transcription onto its saved message so the context
      // survives across batches (no more "context reset" between consecutive photos)
      // and employees can read the extracted text in the dashboard.
      await Promise.all(allMedia.map(async (media) => {
        if (media.analyzed) return;
        media.analyzed = true;
        try {
          const label = media.transcription
            ? `[🎤 Voz transcrita]: ${media.transcription}`
            : media.analysis
              ? `[📷 ${media.media_type === 'document' ? 'Documento' : 'Imagen'} analizada]:\n${media.analysis}`
              : null;
          if (label) await Message.appendMediaAnalysis(media.wa_message_id, label);
        } catch (err) {
          console.error('[WA] Error persisting media analysis:', err.message);
        }
      }));
    } catch (err) {
      console.error('[WA] Batch media analysis error:', err.message);
    }
  }

  // Chat pasado a una persona por el agente: un "urgente" fuera de horario avisa al admin (una sola vez).
  // Solo lotes frescos (no la ráfaga de mensajes viejos tras una reconexión). El bot no responde (está en
  // manual); el aviso nunca frena el lote.
  const fresh = batch.some((b) => b.isStale !== true);
  // Con BOT_FORZAR_APAGADO nada del bot le escribe al cliente (tampoco esta confirmación).
  if (fresh && combinedText && isManualMode(phone) && !botForzadoApagado()) {
    try {
      // Primer "urgente" avisado: se le confirma al cliente (una vez); el chat sigue con la persona
      if (await notifyUrgentAfterHandoff(phone, combinedText)) {
        await sendResponse(sock, remoteJid, URGENT_ACK, firstMsg, phone, await Client.findByPhone(phone));
      }
    } catch (err) {
      console.error(`[WA] Urgent-after-handoff notice failed for ${phone}:`, err.code || err.name || 'error');
    }
  }

  // From here on it's only about REPLYING. In manual mode / bot paused / stale messages we stop here: the media
  // was saved for the employee (not analyzed), and the bot stays silent.
  if (!willRespond) return;

  // Chats del agente: él decide cuándo pasar a una persona (sin la detección de reclamaciones por HTTP).
  // respond envía y guarda la respuesta vía deliver y liga las herramientas del turno al mensaje guardado.
  // Dentro del candado del teléfono respond vuelve a preguntar (shouldRun) si el chat sigue siendo del bot:
  // un lote encolado mientras el turno anterior lo pasó a una persona no corre el modelo ni manda nada.
  // Ya estamos dentro del candado del teléfono (processBatch): respond no vuelve a encolar.
  if (agent) {
    const state = {};
    const response = await agentRespond(phone, combinedText, { ...agentOpts(phone, allMedia, sock, remoteJid, state), alreadyLocked: true, cutoff });
    if (state.dropped) return requeueBatch(phone, batch, sock);
    if (response === AI_DEFERRED) scheduleAIRetry(phone, combinedText, null, remoteJid, sock, null, allMedia, cutoff);
    return;
  }

  // Build combined savedMedia: first item as base, allMedia array attached for batch extraction
  let savedMedia = allMedia.length > 0 ? allMedia[0] : null;
  if (allMedia.length > 1) {
    savedMedia = { ...allMedia[0], allMedia };
  }

  // Auto-detect complaints and create cases
  let client = await Client.findByPhone(phone);
  if (!client) client = await Client.findByPhone(phone);

  if (client && combinedText) {
    try {
      const messageTimestamp = firstMsg.messageTimestamp || new Date().toISOString();
      const complaintDetection = await fetch('http://localhost:3000/api/cases/detect-and-create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message_text: combinedText,
          phone: phone,
          client_id: client.id,
          message_timestamp: messageTimestamp,
        }),
      });
      if (complaintDetection.ok) {
        const result = await complaintDetection.json();
        if (result.is_complaint) {
          console.log(`[WA] Complaint detected for ${phone}: case #${result.case_id} (${result.case_type})`);
        }
      }
    } catch (err) {
      console.error('[WA] Complaint detection error:', err.message);
    }
  }

  const response = await routeMessage(phone, combinedText, firstMsg, savedMedia);

  if (response === AI_DEFERRED) {
    // AI temporarily rate-limited: hold the message (with context) and retry,
    // instead of answering with the robotic error fallback.
    scheduleAIRetry(phone, combinedText, savedMedia, remoteJid, sock, client);
  } else if (response) {
    await sendResponse(sock, remoteJid, response, firstMsg, phone, client);
  }
}

// Notify the assigned employee when a client sends a new message to their chat.
// Dedupes: only one unread "new message" notification per chat, so the bell doesn't flood.
async function notifyNewMessage(client, phone, text) {
  try {
    if (!client?.assigned_to) return;
    const pool = require('../db/pool');
    const { rows } = await pool.query(
      `SELECT id FROM notifications
       WHERE user_id = $1 AND read = false AND type = 'message' AND metadata->>'phone' = $2 LIMIT 1`,
      [client.assigned_to, phone]
    );
    if (rows.length > 0) return; // already an unread one for this chat
    const label = client.name && !/^\d{10,}$/.test(client.name) ? client.name : phone;
    const preview = (text || '[media]').substring(0, 60);
    await Notification.create({
      userId: client.assigned_to,
      type: 'message',
      title: `💬 Nuevo mensaje de ${label}`,
      message: preview,
      link: `/bot-messages?phone=${encodeURIComponent(phone)}`,
      metadata: { phone, clientId: client.id },
    });
  } catch (err) {
    console.error('[WA] New-message notification error:', err.message);
  }
}

// Extract the text/caption of the message a client is replying to (quoted message).
// WhatsApp nests it under each message type's contextInfo.quotedMessage.
function extractQuotedText(message) {
  const m = message || {};
  const types = ['extendedTextMessage', 'imageMessage', 'documentMessage', 'videoMessage', 'audioMessage', 'conversation'];
  let quoted = null;
  for (const t of types) {
    const ctx = m[t]?.contextInfo || m[t]?.extendedTextMessage?.contextInfo;
    if (ctx?.quotedMessage) { quoted = ctx.quotedMessage; break; }
  }
  if (!quoted) return null;
  const qtext = quoted.conversation
    || quoted.extendedTextMessage?.text
    || quoted.imageMessage?.caption
    || quoted.documentMessage?.caption
    || quoted.videoMessage?.caption
    || quoted.documentMessage?.fileName
    || (quoted.imageMessage ? '[imagen]' : null)
    || (quoted.documentMessage ? '[documento]' : null)
    || (quoted.audioMessage ? '[audio]' : null)
    || (quoted.videoMessage ? '[video]' : null)
    || null;
  if (!qtext) return null;
  return qtext.length > 80 ? qtext.substring(0, 80) + '…' : qtext;
}

async function processMessage(msg, sock, isHistory) {
  try {
    const remoteJid = msg.key.remoteJid;

    // Skip group messages and status broadcasts
    if (remoteJid.endsWith('@g.us') || remoteJid === 'status@broadcast') return;

    // Dedupe: Baileys re-delivers the same message several times (reconnects/media
    // retries). If we already processed this wa_message_id, skip it entirely so we
    // don't duplicate the DB row, the saved media, or send a repeated reply.
    if (msg.key?.id) {
      const alreadyProcessed = await Message.findByWaMessageId(msg.key.id);
      if (alreadyProcessed) return;
    }

    const isLid = remoteJid.endsWith('@lid');
    const rawPhone = remoteJid.replace(/@s\.whatsapp\.net$|@lid$/g, '');

    // For privacy @lid accounts, resolve the real phone number so the conversation
    // doesn't split into random lid-only threads.
    let phone = rawPhone;
    if (isLid) {
      // 1) Baileys exposes the real number for @lid contacts as senderPn/participantPn
      const realPn = msg.key?.senderPn || msg.key?.participantPn || null;
      const realPhone = realPn ? String(realPn).replace(/@s\.whatsapp\.net$|@lid$|@pn$/g, '') : null;
      const botNumber = (sock?.user?.id || '').replace(/@s\.whatsapp\.net$|:.*/g, '');

      if (realPhone && realPhone !== rawPhone && realPhone !== botNumber) {
        phone = realPhone;
        console.log(`[WA] Resolved @lid ${rawPhone} → real phone ${realPhone} via senderPn`);
      } else {
        // 2) Fallback: reuse a phone we mapped earlier for this @lid
        const mappedPhone = await Message.findPhoneByWaJid(remoteJid);
        if (mappedPhone) {
          phone = mappedPhone;
          console.log(`[WA] Mapped @lid ${rawPhone} to known phone ${mappedPhone}`);
        } else {
          console.log(`[WA] New @lid contact ${rawPhone} — conversation will use lid until a real phone is known`);
        }
      }
    }

    const pushName = msg.pushName || msg.verifiedBizName || null;
    const isFromMe = msg.key.fromMe === true;
    let text = msg.message?.conversation
      || msg.message?.extendedTextMessage?.text
      || msg.message?.listResponseMessage?.singleSelectReply?.selectedRowId
      // Caption (comment) attached to an image/document/video — e.g. a client sending
      // a document with a note like "Asamblea" was showing only "[documento]".
      || msg.message?.imageMessage?.caption
      || msg.message?.documentMessage?.caption
      || msg.message?.videoMessage?.caption
      || '';

    // Quoted / replied-to message: show which message the client is replying to.
    const quoted = extractQuotedText(msg.message);
    if (quoted) {
      text = text ? `↩️ Resp. a: "${quoted}"\n${text}` : `↩️ Resp. a: "${quoted}"`;
    }

    // WhatsApp shared location has no downloadable media, so it was being ignored.
    // Convert it to a text message with a Google Maps link so it shows in the dashboard.
    const loc = msg.message?.locationMessage;
    if (loc && !text) {
      const lat = loc.degreesLatitude;
      const lng = loc.degreesLongitude;
      const label = loc.name || loc.address || '';
      const link = (lat != null && lng != null) ? `https://maps.google.com/?q=${lat},${lng}` : '';
      text = `📍 Ubicación compartida${label ? `: ${label}` : ''}${link ? `\n${link}` : ''}`.trim();
    }

    // Allow empty text only if there's media (document flow)
    const hasMedia = !!(
      msg.message?.imageMessage
      || msg.message?.documentMessage
      || msg.message?.audioMessage
      || msg.message?.videoMessage
    );

    if (!text && !hasMedia) return;

    // Anti-spam guard: never auto-reply to old messages (offline burst after
    // a reconnect). They are still logged to the dashboard below.
    const msgTs = Number(msg.messageTimestamp || 0) * 1000;
    const isStale = msgTs > 0 && (Date.now() - msgTs) > 120000;

    const willRespond = !isFromMe && !isStale && shouldBotRespond(phone);
    const tag = isFromMe ? '[DIRECT] '
      : isStale ? '[OLD] '
      : !botActive ? '[PAUSED] '
      : manualPhones.has(phone) ? '[MANUAL] '
      : (botMode === 'selected' && !enabledPhones.has(phone)) ? '[INACTIVE] '
      : '';
    console.log(`[WA] ${tag}Mensaje ${isFromMe ? 'enviado a' : 'de'} ${phone}: ${text || '[media]'}`);

    // For inbound messages, ensure we have a client record with the latest pushName.
    // For outbound messages (fromMe), do NOT create a client for the bot's own number.
    // For privacy @lid accounts we never trust pushName — WhatsApp often reports the
    // bot's own business name instead of the real contact, which pollutes clients.
    let client = null;
    if (!isFromMe) {
      client = await Client.findByPhone(phone);
      if (pushName && !isLid) {
        try {
          const updated = await Client.updateOrCreatePushName(phone, pushName);
          client = updated;
        } catch (_) {}
      }
    }

    // Auto-save media (file download only — no Gemini analysis yet)
    // Analysis happens in processBatch AFTER buffer window closes, so all images arrive together
    // History-sync messages skip the download: their media URLs are often expired and
    // bulk-downloading weeks of media would take forever — we store a placeholder instead.
    let savedMedia = null;
    if (hasMedia && !isHistory) {
      try {
        const mediaResult = await saveMediaFromMessage(msg, phone);
        if (mediaResult) {
          savedMedia = await ClientMedia.create({
            phone,
            clientId: client?.id || null,
            waMessageId: msg.key.id,
            mediaType: mediaResult.mediaType,
            mimeType: mediaResult.mimeType,
            originalName: mediaResult.fileName,
            savedName: mediaResult.savedName,
            filePath: mediaResult.filePath,
            fileSize: mediaResult.fileSize,
            context: 'conversation',
          });
        }
      } catch (mediaErr) {
        console.error('[WA] Error saving media:', mediaErr.message);
      }
    }

    // Log message (inbound from client or outbound direct from bot's phone)
    const mediaLabel = msg.message?.imageMessage ? 'foto'
      : msg.message?.documentMessage ? 'documento'
      : msg.message?.audioMessage ? 'audio'
      : msg.message?.videoMessage ? 'video' : 'archivo';
    const logContent = text
      ? (savedMedia ? `${text}\n[📎 adjunto]` : (hasMedia && isHistory ? `[📎 ${mediaLabel}]\n${text}` : text))
      : (savedMedia ? `[📎 ${savedMedia.media_type || 'archivo'}]` : (hasMedia ? `[📎 ${mediaLabel}]` : '[mensaje]'));

    try {
      await Message.create({
        waMessageId: msg.key.id,
        phone,
        clientId: client?.id || null,
        direction: isFromMe ? 'outbound' : 'inbound',
        content: logContent,
        mediaUrl: savedMedia ? `/api/media/${savedMedia.id}/download` : null,
        waJid: remoteJid,  // store real JID (may be @lid for privacy accounts)
        pushName: !isFromMe ? pushName : null,  // contact's WhatsApp display name
        // 'old': history sync, or sent more than 23 h before it arrived; the delay apology skips it (agent/recovery)
        status: !isFromMe && (isHistory || (msgTs > 0 && Date.now() - msgTs > OLD_MS)) ? 'old' : 'sent',
      });
      console.log(`[WA] ✅ Mensaje guardado en BD: ${isHistory ? 'HISTORY ' : ''}${isFromMe ? 'outbound' : 'inbound'} | phone=${phone} | jid=${remoteJid}`);
      // Notify the assigned employee about the new client message (drives the bell badge)
      if (!isFromMe && !isHistory && client) {
        notifyNewMessage(client, phone, text).catch(() => {});
      }
    } catch (saveErr) {
      console.error(`[WA] ❌ Error guardando mensaje phone=${phone} jid=${remoteJid}:`, saveErr.message);
    }

    // Only buffer for processing if it's an inbound message that should get a bot response
    if (!isFromMe && !isHistory) {
      bufferMessage(phone, { msg, text, savedMedia, willRespond, isStale }, sock);
    }

  } catch (err) {
    console.error('[WA] Error procesando mensaje:', err);
    // Do NOT send an error reply here — it can spam users if the socket is flapping
    // or if a burst of old messages fails at once. Errors are logged and surfaced
    // in the dashboard instead.
  }
}

function handleIncomingMessage(msg, sock) {
  return processMessage(msg, sock, false);
}

// History-sync messages (messaging-history.set after a fresh link): store only.
// No bot replies, no employee notifications, no media downloads.
function handleHistoryMessage(msg) {
  return processMessage(msg, null, true);
}

module.exports = {
  bufferMessage,
  startIncoming,
  hasBuffered,
  _takeBuffered, // solo pruebas
  processBatch, // exportado para las pruebas (bufferMessage espera 3 s, o de 4 a 15 s con el agente)
  BUFFER_TIMING: { MESSAGE_BUFFER_MS, AGENT_BUFFER_MS, AGENT_BUFFER_MAX_MS },
  _setAIRetryDelayMs, // solo pruebas
  _setMediaAnalysis, // solo pruebas
  _setBatchProcessor, // solo pruebas
  clearHandoffState,
  handleIncomingMessage,
  handleHistoryMessage,
  setBotActive, isBotActive,
  setBotMode, getBotMode,
  setAssignmentMode, getAssignmentMode,
  setChatEnabled, isChatEnabled, getEnabledPhones,
  setManualMode, isManualMode, getManualPhones, clearManualPhones,
  shouldBotRespond,
  hasPendingRetry: (phone) => pendingAIRetries.has(phone), // a deferred AI retry will still answer this chat
  chatBotOn, toggleChatBot,
};
