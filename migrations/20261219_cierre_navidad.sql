-- Leandro (2026-12-19): Gurú Soluciones cierra por vacaciones desde el 18 de diciembre y reabre el martes 5 de enero.
-- Fechas en hora de RD, ambos días incluidos. Después del 4 de enero deja de aplicar sola.
INSERT INTO business_info (clave, valor, updated_at)
VALUES ('cierre_temporal', '{"desde": "2026-12-18", "hasta": "2027-01-04", "motivo": "vacaciones de Navidad"}'::jsonb, NOW())
ON CONFLICT (clave) DO NOTHING;
