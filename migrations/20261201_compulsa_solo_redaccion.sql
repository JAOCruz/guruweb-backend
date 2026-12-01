-- ============================================================
-- Leandro (2026-12-01): la compulsa la tiene que notarizar el mismo notario que instrumentó el acto original
-- (el que aparece en el documento), así que Gurú solo ofrece la REDACCIÓN. Antes de cotizar hay que ver el
-- documento completo. Idempotente.
-- ============================================================
UPDATE service_catalog
SET notarizacion_price = 0,
    notarizacion = 'no_aplica',
    incluye = 'Solo la redacción de la compulsa del documento, con la revisión de nuestros agentes. La notarización no la hacemos nosotros: la hace el mismo notario que instrumentó el acto original.',
    reglas = COALESCE(reglas, '') || ' La compulsa la tiene que notarizar el mismo notario que instrumentó el acto original (el que aparece en el documento), así que solo ofrecemos la redacción. Antes de cotizar, pida el documento completo (todas las páginas, legibles).'
WHERE name = 'Compulsa Notarial'
  AND COALESCE(reglas, '') NOT LIKE '%mismo notario que instrumentó el acto original%';

UPDATE tramites
SET pasos = (
      SELECT jsonb_agg(
        CASE WHEN p->>'servicio' = 'Compulsa Notarial'
             THEN p || jsonb_build_object(
               'descripcion', 'Solo la redacción de la compulsa. La notarización la hace el mismo notario que instrumentó el acto original, no nosotros.',
               'preguntas', '["¿Me envía el documento completo (todas las páginas)?"]'::jsonb)
             ELSE p END
        ORDER BY (p->>'orden')::int)
      FROM jsonb_array_elements(pasos) p),
    preguntas_obligatorias = array_replace(preguntas_obligatorias, '¿El abogado notario es suyo o usa el nuestro?',
      '¿Me envía el documento completo (todas las páginas) que necesita compulsar?'),
    reglas = COALESCE(reglas, '') || ' La compulsa la notariza el mismo notario que instrumentó el acto original: nosotros solo ofrecemos la redacción.'
WHERE nombre = 'Compulsa'
  AND COALESCE(reglas, '') NOT LIKE '%mismo notario que instrumentó el acto original%';

SELECT 'Migration 20261201_compulsa_solo_redaccion completed successfully' AS status;
