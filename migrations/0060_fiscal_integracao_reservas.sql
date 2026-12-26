-- ============================================================================
-- 0060 — INTEGRAÇÃO ENTRE RESERVAS E EMISSÃO DE NFS-e
-- ----------------------------------------------------------------------------
-- Mudanças aditivas, sem alterar tabelas existentes de reservas/clientes e sem
-- mudar regras tributárias já implementadas no módulo Fiscal.
--
--   fiscal_nfse.reservation_id   vínculo direto da NFS-e com a reserva de origem
--   fiscal_dps.deductions_cents  deduções informadas na emissão
--   fiscal_dps.tax_base_cents    base de cálculo usada na emissão
--   fiscal_dps.iss_amount_cents  valor do ISS calculado na emissão
--   índices para consultar notas por reserva e DPS por origem
-- ============================================================================

ALTER TABLE fiscal_nfse ADD COLUMN reservation_id INTEGER;
ALTER TABLE fiscal_dps ADD COLUMN deductions_cents INTEGER NOT NULL DEFAULT 0;
ALTER TABLE fiscal_dps ADD COLUMN tax_base_cents INTEGER NOT NULL DEFAULT 0;
ALTER TABLE fiscal_dps ADD COLUMN iss_amount_cents INTEGER NOT NULL DEFAULT 0;

UPDATE fiscal_nfse
   SET reservation_id = (
     SELECT d.source_id FROM fiscal_dps d
      WHERE d.id = fiscal_nfse.dps_id
        AND d.company_id = fiscal_nfse.company_id
        AND d.source_type = 'reservation'
   )
 WHERE reservation_id IS NULL;

UPDATE fiscal_dps
   SET tax_base_cents = amount_cents
 WHERE tax_base_cents = 0;

CREATE INDEX IF NOT EXISTS idx_fiscal_nfse_reserva
  ON fiscal_nfse(company_id, reservation_id);

CREATE INDEX IF NOT EXISTS idx_fiscal_dps_origem_estado
  ON fiscal_dps(company_id, source_type, source_id, status);
