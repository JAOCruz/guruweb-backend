const pool = require('../db/pool');

const TTL_MS = 60 * 1000;
let cache = null;
let cachedAt = 0;

async function getBusinessInfo() {
  if (cache && Date.now() - cachedAt < TTL_MS) return cache;
  const { rows } = await pool.query('SELECT clave, valor FROM business_info');
  const info = {};
  for (const r of rows) info[r.clave] = r.valor;
  cache = info;
  cachedAt = Date.now();
  return info;
}

function clearCache() {
  cache = null;
  cachedAt = 0;
}

const WEEKDAYS = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function toMinutes(hhmm) {
  const [h, m] = String(hhmm).split(':').map(Number);
  return h * 60 + (m || 0);
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 24 * 60 * 60 * 1000;

// cierre_temporal: { desde: 'AAAA-MM-DD', hasta: 'AAAA-MM-DD', motivo } — ambos días incluidos, en hora de RD.
// → { desde, hasta, reabre, motivo } si `date` cae dentro; si no (o el cierre está mal escrito), null.
function cierreActivo(date, cierre, zona = 'America/Santo_Domingo') {
  if (!cierre || !ISO_DAY.test(cierre.desde || '') || !ISO_DAY.test(cierre.hasta || '')) return null;
  const hoy = new Intl.DateTimeFormat('en-CA', { timeZone: zona, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
  if (hoy < cierre.desde || hoy > cierre.hasta) return null;
  const reabre = new Date(Date.parse(`${cierre.hasta}T12:00:00Z`) + DAY_MS).toISOString().slice(0, 10);
  return { desde: cierre.desde, hasta: cierre.hasta, reabre, motivo: String(cierre.motivo || '').trim() };
}

// 'AAAA-MM-DD' → "martes 5 de enero" (mediodía UTC: el mismo día en RD).
function fmtFecha(iso) {
  return new Intl.DateTimeFormat('es-DO', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long' })
    .format(new Date(`${iso}T12:00:00Z`)).replace(',', '');
}

function formatCierre(c) {
  const motivo = c.motivo ? ` por ${c.motivo}` : '';
  return `Cierre temporal: el negocio está cerrado${motivo} del ${fmtFecha(c.desde)} al ${fmtFecha(c.hasta)}; ` +
    `reabre el ${fmtFecha(c.reabre)} en el horario de siempre. Mientras tanto nadie del equipo atiende ni revisa nada.`;
}

// Abre inclusivo, cierra exclusivo, evaluado en la zona del horario. Durante un cierre temporal, siempre cerrado.
function isOpen(date, horario, cierre = null) {
  if (!horario) return false;
  if (cierreActivo(date, cierre, horario.zona || 'America/Santo_Domingo')) return false;
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: horario.zona || 'America/Santo_Domingo',
    weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date);
  const get = (t) => parts.find((p) => p.type === t).value;
  const day = WEEKDAYS[get('weekday')];
  if (!(horario.dias || []).includes(day)) return false;
  const mins = Number(get('hour')) * 60 + Number(get('minute'));
  return mins >= toMinutes(horario.abre) && mins < toMinutes(horario.cierra);
}

const DIAS = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];

function fmtHora(hhmm) {
  const [h, m] = String(hhmm).split(':');
  return `${Number(h)}:${m || '00'}`;
}

function formatDias(dias = []) {
  const d = [...dias].sort((a, b) => a - b);
  if (!d.length) return '';
  const consecutive = d.every((v, i) => i === 0 || v === d[i - 1] + 1);
  if (consecutive && d.length > 1) return `${DIAS[d[0]]} a ${DIAS[d[d.length - 1]]}`;
  return d.map((x) => DIAS[x]).join(', ');
}

function formatForPrompt(info = {}) {
  const lines = [];
  const h = info.horario;
  if (h) lines.push(`Horario de atención: ${formatDias(h.dias)}, de ${fmtHora(h.abre)} a ${fmtHora(h.cierra)} hrs (hora de República Dominicana).`);
  if (info.direccion) lines.push(`Dirección: ${info.direccion}.`);
  if (Array.isArray(info.formas_pago) && info.formas_pago.length) lines.push(`Formas de pago: ${info.formas_pago.join(' o ')}.`);
  if (info.entregas) lines.push(`Entregas: ${info.entregas}.`);
  if (Number(info.vigencia_cotizacion_dias) > 0) lines.push(`Las cotizaciones son válidas por ${Number(info.vigencia_cotizacion_dias)} días.`);
  if (Array.isArray(info.tiempos_entrega) && info.tiempos_entrega.length) {
    const t = info.tiempos_entrega.map((x) => `${x.servicio}: ${x.tiempo}${x.nota ? ` (${x.nota})` : ''}`);
    lines.push(`Tiempos de entrega aproximados: ${t.join('; ')}.`);
  }
  if (Array.isArray(info.instituciones) && info.instituciones.length) lines.push(`Certificaciones y trámites solo con: ${info.instituciones.join(', ')}.`);
  if (Array.isArray(info.politicas) && info.politicas.length) {
    lines.push(`Políticas del negocio (dígalas con sus palabras cuando vengan al caso; vea la Regla 13):\n${info.politicas.map((p, k) => `${k + 1}. ${p}`).join('\n')}`);
  }
  return lines.join('\n');
}

// temas_humano: { admin: [...], digitador: [...] } o, en el formato viejo, una lista plana.
function formatTemasHumano(t) {
  if (Array.isArray(t)) return t.length ? `Temas que pasan a una persona (pasar_a_humano): ${t.join(', ')}.` : '';
  if (!t || typeof t !== 'object') return '';
  const lines = [];
  for (const destino of ['admin', 'digitador']) {
    if (Array.isArray(t[destino]) && t[destino].length) {
      lines.push(`Temas que pasan a una persona (pasar_a_humano con destino "${destino}"): ${t[destino].join(', ')}.`);
    }
  }
  return lines.join('\n');
}

module.exports = { getBusinessInfo, isOpen, cierreActivo, formatCierre, fmtFecha, formatForPrompt, formatTemasHumano, clearCache };
