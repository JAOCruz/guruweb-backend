const pool = require('../../db/pool');
const { fold } = require('../text');
const { getBusinessInfo, isOpen, cierreActivo, fmtFecha } = require('../businessInfo');
const { assigneeOrAdmins, activeAdminIds, notifyUsers } = require('./notify');

const keyOf = (phone) => `handoff:${phone}`;
const isUrgent = (text) => /\burgente\b/.test(fold(text));

// destino 'admin': cada admin activo. 'digitador' (o sin destino): el asignado o, si no hay, los admins.
// Urgente: además cada admin activo.
async function sendNotice({ phone, client, urgente, motivo, destino }) {
  const nombre = client?.name || phone;
  let recipients = destino === 'admin'
    ? await activeAdminIds()
    : (await assigneeOrAdmins(client?.assigned_to)).recipients;
  if (urgente) recipients = [...new Set([...recipients, ...(await activeAdminIds())])];
  await notifyUsers(recipients, {
    type: 'handoff',
    title: `${urgente ? '🚨 URGENTE ' : ''}🙋 El bot pasó un chat: ${nombre}`,
    message: motivo ? String(motivo) : 'Un cliente necesita atención de una persona.',
    link: `/bot-messages?phone=${phone}`, metadata: { phone },
  });
}

// El mensaje de espera promete que alguien escribe "a la brevedad": en un cierre temporal se aclara cuándo reabre.
function mensajeEspera(info, now, ingles = false) {
  const base = (ingles && info.mensaje_espera_en) || info.mensaje_espera;
  const c = cierreActivo(now, info.cierre_temporal, info.horario?.zona);
  if (!c) return base;
  const fecha = ingles ? c.reabre : fmtFecha(c.reabre);
  const nota = ingles
    ? `Please note: we are closed${c.motivo ? ' for the holidays' : ''} and reopen on ${fecha}. Our team will reply then.`
    : `Le aviso que estamos cerrados${c.motivo ? ` por ${c.motivo}` : ''} y reabrimos el ${fecha} ⏰. El equipo le responde a partir de ese día.`;
  return [base, nota].filter(Boolean).join('\n\n');
}

// ctx.lastText: último texto del cliente (string, puede faltar); lo pone el bucle del agente.
async function pasar_a_humano(args, ctx) {
  const motivo = args && args.motivo ? String(args.motivo) : '';
  const destino = args && args.destino === 'admin' ? 'admin' : 'digitador';
  const ingles = args && args.idioma === 'en';
  const now = ctx.now || new Date();
  const info = await getBusinessInfo();
  const urgente = !isOpen(now, info.horario, info.cierre_temporal) && isUrgent(ctx.lastText);

  require('../../whatsapp/handler').setManualMode(ctx.phone, true); // perezoso: evita require circular
  await pool.query(
    `INSERT INTO wa_bot_state (key, value, updated_at) VALUES ($1, $2, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [keyOf(ctx.phone), JSON.stringify({ at: now.toISOString(), motivo, destino, urgente_avisado: urgente })]);
  await sendNotice({ phone: ctx.phone, client: ctx.client, urgente, motivo, destino });
  return { mensaje: mensajeEspera(info, now, ingles), urgente };
}

// Chat ya en manual: si el cliente escribe "urgente" fuera de horario, avisa una sola vez.
// El "una sola vez" lo garantiza la base: un UPDATE atómico reclama el aviso y solo quien lo reclamó avisa
// (dos lotes a la vez no avisan dos veces).
// Confirmación al cliente del primer "urgente" (el mensaje de espera le pide escribirlo; Jay, 2026-10-31).
const URGENT_ACK = '🚨 Recibido. Avisé al equipo que su caso es urgente; le escribirán lo antes posible.';

async function notifyUrgentAfterHandoff(phone, text, now = new Date()) {
  if (!isUrgent(text)) return false;
  const info = await getBusinessInfo();
  if (isOpen(now, info.horario, info.cierre_temporal)) return false;
  const { rows } = await pool.query(
    `UPDATE wa_bot_state SET value = jsonb_set(value, '{urgente_avisado}', 'true'), updated_at = NOW()
     WHERE key = $1 AND COALESCE((value->>'urgente_avisado')::boolean, false) = false
     RETURNING value`, [keyOf(phone)]);
  if (!rows.length) return false; // sin traspaso del bot, o ya avisado
  const state = rows[0].value || {};
  const c = await pool.query('SELECT * FROM clients WHERE phone = $1', [phone]);
  await sendNotice({ phone, client: c.rows[0] || null, urgente: true, motivo: state.motivo, destino: state.destino });
  return true;
}

module.exports = { pasar_a_humano, notifyUrgentAfterHandoff, URGENT_ACK, mensajeEspera };
