-- ============================================================================
-- 0058 — MÓDULO FISCAL (NFS-e NACIONAL)
-- ----------------------------------------------------------------------------
-- Estruturas novas, nenhuma tabela existente é alterada. Todo dado fiscal é
-- escopado por company_id (isolamento entre empresas desde o nascimento).
--
--   fiscal_company_settings  cadastro fiscal e configuração de emissão (1 por empresa)
--   fiscal_service_configs   códigos de serviço, alíquota e parâmetros (N por empresa)
--   fiscal_certificates      certificado A1 cifrado (chave privada + cert, nunca em claro)
--   fiscal_takers            tomadores reutilizáveis
--   fiscal_dps               DPS gerada/enviada + idempotência + estado da autorização
--   fiscal_nfse              NFS-e AUTORIZADA (só nasce após confirmação oficial)
--   fiscal_events            histórico técnico das operações fiscais
--   fiscal_operation_logs    histórico de operações feitas por usuários
--   fiscal_files             vínculo entre documentos fiscais (XML/DANFSe) e files
--
-- Nenhuma migração antiga é modificada. Sem transação SQL explícita (D1).
-- ============================================================================

CREATE TABLE IF NOT EXISTS fiscal_company_settings (
  company_id            INTEGER PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
  legal_name            TEXT NOT NULL DEFAULT '',
  trade_name            TEXT NOT NULL DEFAULT '',
  cnpj                  TEXT NOT NULL DEFAULT '',
  municipal_registration TEXT NOT NULL DEFAULT '',
  address_street        TEXT NOT NULL DEFAULT '',
  address_number        TEXT NOT NULL DEFAULT '',
  address_complement    TEXT NOT NULL DEFAULT '',
  address_district      TEXT NOT NULL DEFAULT '',
  address_city          TEXT NOT NULL DEFAULT '',
  address_state         TEXT NOT NULL DEFAULT '',
  address_zip           TEXT NOT NULL DEFAULT '',
  municipality_ibge     TEXT NOT NULL DEFAULT '',
  tax_regime            TEXT NOT NULL DEFAULT '',
  tax_framework         TEXT NOT NULL DEFAULT '',
  environment           TEXT NOT NULL DEFAULT 'homologacao'
                        CHECK (environment IN ('homologacao','producao')),
  dps_series            TEXT NOT NULL DEFAULT '1',
  next_dps_number       INTEGER NOT NULL DEFAULT 1,
  emission_enabled      INTEGER NOT NULL DEFAULT 0,
  default_service_id    INTEGER,
  created_at            TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at            TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS fiscal_service_configs (
  id                       INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id               INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  name                     TEXT NOT NULL,
  service_code             TEXT NOT NULL,
  description              TEXT NOT NULL,
  municipal_tax_code       TEXT NOT NULL DEFAULT '',
  iss_rate                 REAL NOT NULL DEFAULT 0,
  incidence_municipality_ibge TEXT NOT NULL DEFAULT '',
  withholding_indicator    TEXT NOT NULL DEFAULT 'nao'
                           CHECK (withholding_indicator IN ('nao','sim')),
  nbs_code                 TEXT NOT NULL DEFAULT '',
  active                   INTEGER NOT NULL DEFAULT 1,
  created_at               TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at               TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_fiscal_service_company ON fiscal_service_configs(company_id, active);

CREATE TABLE IF NOT EXISTS fiscal_certificates (
  id                       INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id               INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  label                    TEXT NOT NULL DEFAULT 'Certificado A1',
  kind                     TEXT NOT NULL DEFAULT 'A1' CHECK (kind IN ('A1')),
  subject_cn               TEXT NOT NULL DEFAULT '',
  issuer_cn                TEXT NOT NULL DEFAULT '',
  serial_number            TEXT NOT NULL DEFAULT '',
  fingerprint_sha256       TEXT NOT NULL DEFAULT '',
  valid_from               TEXT NOT NULL,
  valid_until              TEXT NOT NULL,
  encrypted_private_key    TEXT NOT NULL,
  encrypted_certificate    TEXT NOT NULL,
  active                   INTEGER NOT NULL DEFAULT 1,
  last_validated_at        TEXT,
  created_by               INTEGER REFERENCES users(id),
  created_at               TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at               TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_fiscal_cert_company ON fiscal_certificates(company_id, active);
-- Um certificado ativo por empresa.
CREATE UNIQUE INDEX IF NOT EXISTS idx_fiscal_cert_ativo
  ON fiscal_certificates(company_id) WHERE active = 1;

CREATE TABLE IF NOT EXISTS fiscal_takers (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id        INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  doc_type          TEXT NOT NULL CHECK (doc_type IN ('CPF','CNPJ')),
  doc               TEXT NOT NULL,
  name              TEXT NOT NULL,
  email             TEXT NOT NULL DEFAULT '',
  phone             TEXT NOT NULL DEFAULT '',
  address_street    TEXT NOT NULL DEFAULT '',
  address_number    TEXT NOT NULL DEFAULT '',
  address_complement TEXT NOT NULL DEFAULT '',
  address_district  TEXT NOT NULL DEFAULT '',
  address_city      TEXT NOT NULL DEFAULT '',
  address_state     TEXT NOT NULL DEFAULT '',
  address_zip       TEXT NOT NULL DEFAULT '',
  municipality_ibge TEXT NOT NULL DEFAULT '',
  created_at        TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at        TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_fiscal_taker_doc ON fiscal_takers(company_id, doc_type, doc);

CREATE TABLE IF NOT EXISTS fiscal_dps (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id           INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  dps_id               TEXT NOT NULL,
  environment          TEXT NOT NULL CHECK (environment IN ('homologacao','producao')),
  series               TEXT NOT NULL,
  number               INTEGER NOT NULL,
  status               TEXT NOT NULL DEFAULT 'rascunho'
                       CHECK (status IN ('rascunho','enviando','processando','autorizada','rejeitada','falha','cancelada')),
  idempotency_key      TEXT NOT NULL,
  source_type          TEXT NOT NULL DEFAULT 'manual' CHECK (source_type IN ('manual','reservation')),
  source_id            INTEGER,
  taker_id             INTEGER REFERENCES fiscal_takers(id) ON DELETE SET NULL,
  service_config_id    INTEGER NOT NULL REFERENCES fiscal_service_configs(id),
  competence_date      TEXT NOT NULL,
  issue_at             TEXT NOT NULL,
  amount_cents         INTEGER NOT NULL CHECK (amount_cents > 0),
  description          TEXT NOT NULL,
  service_code         TEXT NOT NULL,
  municipal_tax_code   TEXT NOT NULL DEFAULT '',
  iss_rate             REAL NOT NULL DEFAULT 0,
  incidence_ibge       TEXT NOT NULL DEFAULT '',
  withholding          TEXT NOT NULL DEFAULT 'nao',
  tax_regime           TEXT NOT NULL DEFAULT '',
  taker_doc_type       TEXT NOT NULL,
  taker_doc            TEXT NOT NULL,
  taker_name           TEXT NOT NULL,
  request_xml          TEXT,
  response_xml         TEXT,
  protocol             TEXT,
  error_code           TEXT,
  error_message        TEXT,
  created_by           INTEGER REFERENCES users(id),
  created_at           TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at           TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_fiscal_dps_id ON fiscal_dps(dps_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_fiscal_dps_idem ON fiscal_dps(company_id, idempotency_key);
CREATE INDEX IF NOT EXISTS idx_fiscal_dps_company ON fiscal_dps(company_id, created_at);
CREATE INDEX IF NOT EXISTS idx_fiscal_dps_source ON fiscal_dps(company_id, source_type, source_id);

CREATE TABLE IF NOT EXISTS fiscal_nfse (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id           INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  dps_id               INTEGER NOT NULL REFERENCES fiscal_dps(id),
  access_key           TEXT NOT NULL,
  number               TEXT NOT NULL DEFAULT '',
  protocol             TEXT NOT NULL DEFAULT '',
  issue_at             TEXT NOT NULL,
  competence_date      TEXT NOT NULL,
  taker_name           TEXT NOT NULL,
  taker_doc            TEXT NOT NULL,
  amount_cents         INTEGER NOT NULL,
  iss_amount_cents     INTEGER NOT NULL DEFAULT 0,
  status               TEXT NOT NULL DEFAULT 'autorizada'
                       CHECK (status IN ('autorizada','cancelada')),
  xml_file_id          TEXT,
  danfse_file_id       TEXT,
  cancelled_at         TEXT,
  cancellation_reason  TEXT,
  cancellation_code    TEXT,
  created_at           TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at           TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_fiscal_nfse_key ON fiscal_nfse(access_key);
CREATE INDEX IF NOT EXISTS idx_fiscal_nfse_company ON fiscal_nfse(company_id, issue_at);

CREATE TABLE IF NOT EXISTS fiscal_events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id  INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  dps_id      INTEGER REFERENCES fiscal_dps(id) ON DELETE SET NULL,
  nfse_id     INTEGER REFERENCES fiscal_nfse(id) ON DELETE SET NULL,
  type        TEXT NOT NULL,
  protocol    TEXT,
  detail      TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_fiscal_events_company ON fiscal_events(company_id, created_at);
CREATE INDEX IF NOT EXISTS idx_fiscal_events_dps ON fiscal_events(dps_id);

CREATE TABLE IF NOT EXISTS fiscal_operation_logs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id  INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  user_id     INTEGER,
  operation   TEXT NOT NULL,
  entity      TEXT NOT NULL,
  entity_id   INTEGER,
  status      TEXT NOT NULL DEFAULT 'ok',
  detail      TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_fiscal_oplog_company ON fiscal_operation_logs(company_id, created_at);

CREATE TABLE IF NOT EXISTS fiscal_files (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id  INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  nfse_id     INTEGER REFERENCES fiscal_nfse(id) ON DELETE CASCADE,
  dps_id      INTEGER REFERENCES fiscal_dps(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('xml','danfse','evento')),
  file_id     TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  mime        TEXT NOT NULL,
  size        INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_fiscal_files_company ON fiscal_files(company_id, nfse_id);
