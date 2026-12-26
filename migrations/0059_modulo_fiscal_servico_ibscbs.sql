-- ============================================================================
-- 0059 — PARÂMETROS FISCAIS DO SERVIÇO PARA O LEIAUTE 1.02 (NT 009)
-- ----------------------------------------------------------------------------
-- Campos novos em fiscal_service_configs; nenhuma tabela existente é alterada
-- e nenhuma migration antiga é modificada. Todos têm default para não quebrar
-- serviços já cadastrados; a validação de preenchimento ocorre na emissão.
--
--   issqn_taxation      tributação do ISSQN: 1 tributável, 4 não incidência
--   ibscbs_cst          CST do IBS/CBS (3 dígitos)
--   ibscbs_c_class_trib cClassTrib do IBS/CBS (6 dígitos)
--   ibscbs_c_ind_op     cIndOp do IBS/CBS (6 dígitos, Anexo VII)
--   ibscbs_ncm          NCM do bem móvel locado (8 dígitos, só 99.04.01)
--   ibscbs_ncm_desc     descrição do bem móvel locado
--   ibscbs_ncm_qty      quantidade de bens móveis (1 a 999)
--   approx_tax_*        percentuais aproximados de tributos (Lei 12.741/2012)
-- ============================================================================

ALTER TABLE fiscal_service_configs ADD COLUMN issqn_taxation TEXT NOT NULL DEFAULT '1';
ALTER TABLE fiscal_service_configs ADD COLUMN ibscbs_cst TEXT NOT NULL DEFAULT '';
ALTER TABLE fiscal_service_configs ADD COLUMN ibscbs_c_class_trib TEXT NOT NULL DEFAULT '';
ALTER TABLE fiscal_service_configs ADD COLUMN ibscbs_c_ind_op TEXT NOT NULL DEFAULT '';
ALTER TABLE fiscal_service_configs ADD COLUMN ibscbs_ncm TEXT NOT NULL DEFAULT '';
ALTER TABLE fiscal_service_configs ADD COLUMN ibscbs_ncm_desc TEXT NOT NULL DEFAULT '';
ALTER TABLE fiscal_service_configs ADD COLUMN ibscbs_ncm_qty INTEGER NOT NULL DEFAULT 0;
ALTER TABLE fiscal_service_configs ADD COLUMN approx_tax_fed REAL NOT NULL DEFAULT 0;
ALTER TABLE fiscal_service_configs ADD COLUMN approx_tax_est REAL NOT NULL DEFAULT 0;
ALTER TABLE fiscal_service_configs ADD COLUMN approx_tax_mun REAL NOT NULL DEFAULT 0;
