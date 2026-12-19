-- Leandro (2026-12-19, chat de una clienta): el bot dijo que el contrato de alquiler sencillo "incluye 2 originales"
-- y lo cotizó con 1 foja. Entregamos 1 solo original (igual que el 2026-12-04) y el contrato de alquiler sencillo
-- de vivienda/inmueble tiene 2 fojas.
UPDATE service_catalog
SET reglas = replace(reglas, 'Incluye 2 originales;', 'Incluye 1 original;'), updated_at = NOW()
WHERE reglas LIKE '%Incluye 2 originales;%';

UPDATE service_catalog
SET fojas = 2, updated_at = NOW()
WHERE name IN ('Contrato de Alquiler - Vivienda Sencillo', 'Contrato de Alquiler - Vivienda (Sencillo)',
               'Contrato de Alquileres o Renta Inmueble (Sencillo)')
  AND COALESCE(fojas, 1) = 1;
