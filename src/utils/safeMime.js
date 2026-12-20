// Tipos que el backend sirve tal cual; cualquier otro (HTML, SVG, XML, JS…) va como binario para que el navegador
// no lo interprete. El tipo de un archivo de WhatsApp lo declara quien lo manda (auditoría 2026-12-19).
const SAFE = /^(image\/(jpeg|png|webp|gif|heic|heif)|audio\/[\w.+-]+|video\/(mp4|3gpp|quicktime|webm)|application\/pdf|application\/msword|application\/vnd\.openxmlformats-officedocument\.[\w.]+|application\/vnd\.ms-excel|text\/plain)(\s*;.*)?$/i;

function safeMime(t) {
  const s = String(t || '').trim();
  return SAFE.test(s) ? s : 'application/octet-stream';
}

// Para Content-Disposition: sin comillas, saltos de línea ni caracteres de control.
function safeFilename(name) {
  const s = String(name || '').replace(/["\\\r\n\x00-\x1f\x7f;]/g, '_').slice(0, 150).trim();
  return s || 'archivo';
}

module.exports = { safeMime, safeFilename };
