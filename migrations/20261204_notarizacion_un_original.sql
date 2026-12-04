-- ============================================================
-- Leandro (2026-12-04, captura): «CORREGIR que solo es 1 solo original que entregamos». Notarizar un documento que
-- el cliente trae (RD$700) incluye 1 original; cada original adicional es un duplicado. Antes decía "hasta 2
-- originales o copias". Idempotente.
-- ============================================================
UPDATE service_catalog
SET incluye = 'Revisión del documento; firma y sello de un abogado notario público; 1 original por documento. Si no está firmado, se imprime y las partes firman ante el notario.',
    reglas = 'Precio por documento: cotice cada documento por separado (cantidad = número de documentos de este tipo). Incluye 1 original por documento; cada original adicional es un duplicado (páselo en duplicados). Por lo general no importa si el documento ya está firmado. Si es una venta (vehículo, inmueble u otro bien), use "Notarización de Contrato (solo notarizar)", que va por el valor del bien.'
WHERE name = 'Notarización de Documento (solo notarizar)'
  AND (incluye LIKE '%2 originales%' OR reglas LIKE '%más de 2%');

SELECT 'Migration 20261204_notarizacion_un_original completed successfully' AS status;
