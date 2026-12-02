const Message = require('../models/Message');
const Client = require('../models/Client');
const ClientMedia = require('../models/ClientMedia');
const Notification = require('../models/Notification');
const storage = require('../utils/storage');
const config = require('../config');
const { shouldBotRespond, bufferMessage, startIncoming } = require('./handler');
const cloudApi = require('./cloudApi');
const { toContactId } = require('./contactId');

// Meta accepted the send but could not deliver it: outside the 24 h window (131047 -> WINDOW_CLOSED) or
// generic undeliverable (131026 -> SEND_FAILED, not the window)
const REVERT_CODES = new Set([131047, 131026]);

const processingIds = new Set();

const MIME_EXTENSIONS = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'application/pdf': '.pdf',
  'application/msword': '.doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.ms-excel': '.xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'audio/ogg; codecs=opus': '.ogg',
  'audio/mpeg': '.mp3',
  'video/mp4': '.mp4',
  'application/zip': '.zip',
  'application/x-zip-compressed': '.zip',
};

function getExtension(mimeType, fileName) {
  if (fileName) {
    const ext = fileName.includes('.') ? fileName.slice(fileName.lastIndexOf('.')) : '';
    if (ext) return ext;
  }
  return MIME_EXTENSIONS[mimeType] || '.bin';
}

// Profile name; someone with a username and no name shows as "@username"
function getPushName(value, from) {
  const contacts = value?.contacts || [];
  const contact = contacts.find((c) => (c.wa_id && c.wa_id === from) || (c.user_id && c.user_id === from));
  const name = contact?.profile?.name;
  if (name) return name;
  return contact?.profile?.username ? `@${contact.profile.username}` : null;
}

const normalizePhone = toContactId;
// The phone when Meta sends it; users who hide it behind a username only come with their BSUID
const senderOf = (message) => message?.from || message?.from_user_id || null;

async function notifyNewMessage(client, phone, text) {
  try {
    if (!client?.assigned_to) return;
    const pool = require('../db/pool');
    const { rows } = await pool.query(
      `SELECT id FROM notifications
       WHERE user_id = $1 AND read = false AND type = 'message' AND metadata->>'phone' = $2 LIMIT 1`,
      [client.assigned_to, phone]
    );
    if (rows.length > 0) return;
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
    console.error('[WA Cloud] New-message notification error:', err.message);
  }
}

async function saveCloudMedia(mediaId, mimeType, fileName, mediaType, phone, waMessageId) {
  const meta = await cloudApi.getMediaUrl(mediaId);
  const buffer = await cloudApi.downloadMedia(meta.url);
  const ext = getExtension(meta.mime_type || mimeType, fileName);
  const timestamp = Date.now();
  const savedName = `${timestamp}_${waMessageId}${ext}`;
  const filePath = storage.saveBuffer(buffer, `media/${phone}`, savedName);
  return {
    filePath,
    fileName: fileName || savedName,
    savedName,
    mimeType: meta.mime_type || mimeType,
    mediaType,
    fileSize: buffer.length,
  };
}

// The Baileys pipeline (batching, voice notes, photo analysis, complaints, AI retries) replies
// through `sock.sendMessage(jid, { text })`: this answers that call through Meta
function cloudSock(phone) {
  return {
    sendMessage: (_jid, content) => cloudApi.sendTextMessage(phone, content.text),
  };
}

// The same Meta app can serve more than one number: only handle the one configured here
function isOurNumber(value) {
  const id = value?.metadata?.phone_number_id;
  return !!id && String(id) === String(config.wa.cloud.phoneNumberId);
}

function normalizeMessage(message, value) {
  const phone = normalizePhone(message.from);
  const remoteJid = `${phone}@s.whatsapp.net`;
  const pushName = getPushName(value, message.from);
  const timestamp = Number(message.timestamp) || Math.floor(Date.now() / 1000);

  const normalized = {
    key: { id: message.id, remoteJid, fromMe: false },
    messageTimestamp: timestamp,
    pushName,
    message: {},
  };

  let text = '';

  switch (message.type) {
    case 'text': {
      text = message.text?.body || '';
      normalized.message.conversation = text;
      break;
    }
    case 'image': {
      const img = message.image || {};
      text = img.caption || '';
      normalized.message.imageMessage = {
        mimetype: img.mime_type,
        caption: img.caption || '',
        mediaId: img.id,
      };
      break;
    }
    case 'document': {
      const doc = message.document || {};
      text = doc.caption || '';
      normalized.message.documentMessage = {
        mimetype: doc.mime_type,
        caption: doc.caption || '',
        fileName: doc.filename || 'document',
        mediaKey: true,
        mediaId: doc.id,
      };
      break;
    }
    case 'audio': {
      const aud = message.audio || {};
      normalized.message.audioMessage = {
        mimetype: aud.mime_type,
        mediaKey: true,
        mediaId: aud.id,
      };
      break;
    }
    case 'video': {
      const vid = message.video || {};
      text = vid.caption || '';
      normalized.message.videoMessage = {
        mimetype: vid.mime_type,
        caption: vid.caption || '',
        mediaId: vid.id,
      };
      break;
    }
    case 'location': {
      const loc = message.location || {};
      const lat = loc.latitude;
      const lng = loc.longitude;
      const label = loc.name || loc.address || '';
      const link = (lat != null && lng != null) ? `https://maps.google.com/?q=${lat},${lng}` : '';
      text = `📍 Ubicación compartida${label ? `: ${label}` : ''}${link ? `\n${link}` : ''}`.trim();
      normalized.message.conversation = text;
      break;
    }
    case 'interactive': {
      // a tap on a reply button or a list option
      const it = message.interactive || {};
      text = it.button_reply?.title || it.list_reply?.title || '';
      normalized.message.conversation = text;
      break;
    }
    case 'button': {
      // quick-reply button of a template
      text = message.button?.text || '';
      normalized.message.conversation = text;
      break;
    }
    case 'sticker': {
      // saved and shown in the chat like a small picture, but the bot does not answer it
      const st = message.sticker || {};
      normalized.message.stickerMessage = { mimetype: st.mime_type || 'image/webp', mediaId: st.id };
      break;
    }
    default:
      // reactions, contacts, unsupported…: stored with a readable line (specialContent), never answered
      text = '';
  }

  return { normalized, text };
}

async function getQuotedContent(quotedId) {
  try {
    const row = await Message.findByWaMessageId(quotedId);
    if (!row?.id) return null;
    const quoted = await Message.findById(row.id);
    if (!quoted?.content) return null;
    return quoted.content.length > 80 ? `${quoted.content.substring(0, 80)}…` : quoted.content;
  } catch (_) {
    return null;
  }
}

const mediaInfoOf = (normalized) => normalized.message.imageMessage
  || normalized.message.documentMessage
  || normalized.message.audioMessage
  || normalized.message.videoMessage;

// Saves a message's photo, sticker or file, whichever side wrote it. null when it has none or it could not be saved.
async function storeMedia(normalized, waMessageId, phone, client) {
  const mediaInfo = mediaInfoOf(normalized) || normalized.message.stickerMessage;
  if (!mediaInfo?.mediaId) return null;
  try {
    const mediaType = normalized.message.imageMessage ? 'image'
      : normalized.message.documentMessage ? 'document'
      : normalized.message.audioMessage ? 'audio'
      : normalized.message.stickerMessage ? 'sticker'
      : 'video';
    const fileName = normalized.message.documentMessage?.fileName || undefined;
    const mediaResult = await saveCloudMedia(mediaInfo.mediaId, mediaInfo.mimetype, fileName, mediaType, phone, waMessageId);
    return await ClientMedia.create({
      phone,
      clientId: client?.id || null,
      waMessageId,
      mediaType,
      mimeType: mediaResult.mimeType,
      originalName: fileName || mediaResult.fileName,
      savedName: mediaResult.savedName,
      filePath: mediaResult.filePath,
      fileSize: mediaResult.fileSize,
      context: 'conversation',
    });
  } catch (mediaErr) {
    console.error('[WA Cloud] Error saving media:', mediaErr.message);
    return null;
  }
}

function contentForChat(text, normalized, savedMedia, type) {
  const mediaLabel = normalized.message.imageMessage ? 'foto'
    : normalized.message.documentMessage ? 'documento'
    : normalized.message.audioMessage ? 'audio'
    : normalized.message.videoMessage ? 'video'
    : normalized.message.stickerMessage ? 'sticker' : 'archivo';
  if (text) return savedMedia ? `${text}\n[📎 adjunto]` : text;
  if (savedMedia) return `[📎 ${savedMedia.media_type || mediaLabel}]`;
  return mediaInfoOf(normalized) || normalized.message.stickerMessage ? `[📎 ${mediaLabel}]` : `[${type}]`;
}

// What Meta could not hand over ("unsupported"): say why and send them to the phone
const UNSUPPORTED_LINES = [
  [/edit/, '✏️ El cliente editó un mensaje. WhatsApp no deja ver el cambio aquí; míralo en el celular.'],
  [/view_?once/, '📵 Foto o video de ver una sola vez. WhatsApp no deja verlo aquí; míralo en el celular.'],
  [/poll/, '📊 El cliente mandó una encuesta. WhatsApp no deja verla aquí; mírala en el celular.'],
  [/event/, '📅 El cliente mandó un evento. WhatsApp no deja verlo aquí; míralo en el celular.'],
  [/delete|revoke/, '🗑️ El cliente borró un mensaje.'],
];
const UNSUPPORTED_DEFAULT = '📵 El cliente mandó algo que WhatsApp no deja ver aquí. Míralo en el celular.';

// The chat line for messages with no text or file: reactions, shared contacts, unsupported. null for the rest.
async function specialContent(message) {
  switch (message?.type) {
    case 'reaction': {
      const emoji = message.reaction?.emoji;
      if (!emoji) return 'Quitó su reacción';
      const quoted = message.reaction?.message_id ? await getQuotedContent(message.reaction.message_id) : null;
      return quoted ? `${emoji} reaccionó a: "${quoted}"` : `${emoji} reaccionó a un mensaje`;
    }
    case 'contacts': {
      const list = (message.contacts || []).map((c) => {
        const name = c.name?.formatted_name || [c.name?.first_name, c.name?.last_name].filter(Boolean).join(' ') || 'Sin nombre';
        const phone = c.phones?.[0]?.phone;
        return phone ? `${name} · ${phone}` : name;
      });
      return list.length ? `👤 Contacto compartido: ${list.join(', ')}` : '👤 Contacto compartido';
    }
    case 'unsupported': {
      const kind = String(message.unsupported?.type || '').toLowerCase();
      const code = message.errors?.[0]?.code || '';
      console.warn(`[WA Cloud] Unsupported message: type=${kind || '?'} code=${code}`); // no content, no phone
      const hit = UNSUPPORTED_LINES.find(([re]) => re.test(kind));
      return hit ? hit[1] : UNSUPPORTED_DEFAULT;
    }
    default:
      return null;
  }
}

// What the business writes from the WhatsApp Business app on the phone: goes in the chat as sent. The bot does not react.
async function processEcho(echo, value) {
  const to = echo?.to || echo?.to_user_id;
  if (!echo?.id || !to || processingIds.has(echo.id)) return;
  processingIds.add(echo.id);
  try {
    if (await Message.findByWaMessageId(echo.id)) return;
    const phone = normalizePhone(to);
    const { normalized, text } = normalizeMessage({ ...echo, from: to }, value);
    const client = await Client.findByPhone(phone);
    const savedMedia = await storeMedia(normalized, echo.id, phone, client);
    await Message.create({
      waMessageId: echo.id,
      phone,
      clientId: client?.id || null,
      direction: 'outbound',
      // a reaction or contact from the phone reads like the client's; "unsupported" lines talk about the client, so not here
      content: (!text && !savedMedia && ['reaction', 'contacts'].includes(echo.type) && await specialContent(echo))
        || contentForChat(text, normalized, savedMedia, echo.type),
      mediaUrl: savedMedia ? `/api/media/${savedMedia.id}/download` : null,
      waJid: `${phone}@s.whatsapp.net`,
      replyTo: echo.context?.id || null,
    });
  } finally {
    processingIds.delete(echo.id);
  }
}

async function processSingleMessage(message, value) {
  if (!message || !message.id || !senderOf(message)) return;
  if (!message.from) message = { ...message, from: message.from_user_id };

  // Deduplicate in-memory to avoid racing on bursts / Meta retries.
  if (processingIds.has(message.id)) return;
  processingIds.add(message.id);
  let endIncoming = () => {};

  try {
    const alreadyProcessed = await Message.findByWaMessageId(message.id);
    if (alreadyProcessed) return;

    const phone = normalizePhone(message.from);
    const { normalized, text } = normalizeMessage(message, value);
    const remoteJid = normalized.key.remoteJid;
    const pushName = normalized.pushName;

    // If the message is a reply, prepend a preview of the quoted message.
    let finalText = text;
    const quotedId = message.context?.id;
    if (quotedId) {
      const qtext = await getQuotedContent(quotedId);
      if (qtext) {
        finalText = finalText
          ? `↩️ Resp. a: "${qtext}"\n${finalText}`
          : `↩️ Resp. a: "${qtext}"`;
        normalized.message.conversation = finalText;
      }
    }

    const msgTs = Number(message.timestamp || 0) * 1000;
    const isStale = msgTs > 0 && (Date.now() - msgTs) > 120000;
    const willRespond = !isStale && shouldBotRespond(phone);
    // mientras se descarga, el lote de este chat no se cierra (el bot no contesta solo lo que llegó antes)
    if (willRespond) endIncoming = startIncoming(phone);

    const tag = isStale ? '[OLD] ' : !shouldBotRespond(phone) ? '[MANUAL/INACTIVE] ' : '';
    console.log(`[WA Cloud] ${tag}Mensaje de ${phone} (${message.type})`);

    let client = await Client.findByPhone(phone);
    if (pushName) {
      try {
        client = await Client.updateOrCreatePushName(phone, pushName);
      } catch (_) {}
    }

    const mediaInfo = mediaInfoOf(normalized);
    const savedMedia = await storeMedia(normalized, message.id, phone, client);
    // The chat keeps the client's own words; the quoted message goes in reply_to (shown as a preview).
    // The bot still gets finalText with the "↩️ Resp. a" line.
    const logContent = (!text && !savedMedia && await specialContent(message))
      || contentForChat(text, normalized, savedMedia, message.type);

    try {
      await Message.create({
        waMessageId: message.id,
        phone,
        clientId: client?.id || null,
        direction: 'inbound',
        content: logContent,
        mediaUrl: savedMedia ? `/api/media/${savedMedia.id}/download` : null,
        waJid: remoteJid,
        pushName,
        replyTo: quotedId || null,
        // the delay apology skips both: 'old' (more than 23 h) and 'manual' (the bot was not in charge of the chat when it
        // arrived, so switching the chat to the bot later does not make it apologize for it)
        status: msgTs > 0 && Date.now() - msgTs > 23 * 3600 * 1000 ? 'old' : !shouldBotRespond(phone) ? 'manual' : 'sent',
      });
      console.log(`[WA Cloud] ✅ Mensaje guardado en BD: inbound | phone=${phone} | jid=${remoteJid}`);
      if (client) {
        notifyNewMessage(client, phone, finalText).catch(() => {});
      }
    } catch (saveErr) {
      console.error(`[WA Cloud] ❌ Error guardando mensaje phone=${phone}:`, saveErr.message);
    }

    // Nothing to answer (a reaction, a sticker…)
    if (!finalText && !mediaInfo) return;

    if (willRespond) {
      cloudApi.markAsRead(message.id).catch((err) => console.warn('[WA Cloud] markAsRead failed:', err.message));
    }
    // Same as Baileys: grouped for 3s, media analyzed, then answered only if willRespond
    bufferMessage(phone, { msg: normalized, text: finalText, savedMedia, willRespond, isStale }, cloudSock(phone));
  } finally {
    endIncoming();
    processingIds.delete(message.id);
  }
}

async function processWebhookPayload(payload) {
  if (!payload || typeof payload !== 'object') return;

  const entries = payload.entry || [];
  for (const entry of entries) {
    const changes = entry.changes || [];
    for (const change of changes) {
      const value = change.value || {};
      if (!isOurNumber(value)) {
        console.warn('[WA Cloud] Event for another phone number — ignored');
        continue;
      }
      for (const st of value.statuses || []) {
        if (st.status !== 'failed') continue;
        const e = (st.errors || [])[0] || {};
        // ids and codes only: never the recipient's phone
        console.error(`[WA Cloud] ❌ Not delivered: message=${st.id || '?'} code=${e.code || ''} ${e.title || ''}`.trim());
        try {
          await Message.markFailedByWaId(st.id, Number(e.code) === 131047 ? 'failed_window' : 'failed');
        } catch (err) {
          console.error('[WA Cloud] could not mark message failed:', err.code || err.name || 'ERROR');
        }
        if (!REVERT_CODES.has(Number(e.code))) continue;
        try {
          // A quote or document the panel sent with this id goes back to "ready, not sent" (see agent/delivery)
          await require('../agent/delivery').revertWindowClosed(st.id, Number(e.code) === 131047 ? 'WINDOW_CLOSED' : 'SEND_FAILED');
        } catch (err) {
          console.error('[WA Cloud] window-closed revert failed:', err.code || err.name || 'ERROR');
        }
      }
      for (const echo of value.message_echoes || []) {
        try {
          await processEcho(echo, value);
        } catch (err) {
          console.error('[WA Cloud] Error saving a message written on the phone:', err.code || err.name || 'ERROR');
        }
      }
      const messages = value.messages || [];
      for (const message of messages) {
        try {
          await processSingleMessage(message, value);
        } catch (err) {
          console.error('[WA Cloud] Error processing message:', err.message);
        }
      }
    }
  }
}

module.exports = {
  processWebhookPayload,
  normalizeMessage,
  isOurNumber,
  cloudSock,
};
