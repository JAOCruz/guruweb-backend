-- Seguimiento de cotizaciones (Jay, 2026-11-30): ahora viene apagado para todos los clientes y el equipo lo
-- enciende por cliente desde el chat, cuando aplica. Reemplaza a clients.followup_off. Idempotente.
ALTER TABLE IF EXISTS clients ADD COLUMN IF NOT EXISTS followup_on BOOLEAN NOT NULL DEFAULT false;

SELECT 'Migration 20261130_seguimiento_por_cliente completed successfully' AS status;
