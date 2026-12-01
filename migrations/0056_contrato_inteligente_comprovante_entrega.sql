-- ============================================================================
-- 0056 — CONTRATO INTELIGENTE + COMPROVANTE DIGITAL DE ENTREGA
-- ----------------------------------------------------------------------------
-- Apenas ADITIVA: nenhuma tabela existente e reconstruida, nenhuma linha e
-- tocada e nenhum contrato antigo muda. Tudo escopado por company_id
-- (multi-tenant), no mesmo padrao das migrations 0027/0055.
--
-- 1. CATEGORIAS CONTRATUAIS (por empresa)
--    Classificacao contratual independente do nome comercial do produto e da
--    categoria comercial (`categories`, migration 0001). Cada empresa cria as
--    suas; nenhuma categoria e fixa no codigo.
-- 2. PRODUTO <-> CATEGORIA CONTRATUAL (N:N)
--    Um kit/produto pode ter varias categorias (mesa + cadeira + forro...).
-- 3. CLAUSULAS CONTRATUAIS
--    Texto livre, titulo, ordem, ativa/inativa e tipo (geral | condicional).
--    Cliente condicional aponta para uma ou mais categorias contratuais.
-- 4. SNAPSHOT DO CONTRATO GERADO
--    contracts.clauses_snapshot / replacements_snapshot guardam o que foi
--    efetivamente usado na geracao. O corpo (contracts.body) ja e congelado;
--    estas colunas permitem auditar/estruturar o historico. NULL nos contratos
--    anteriores = comportamento de sempre.
-- 5. COMPROVANTE DIGITAL DE ENTREGA
--    Documento INDEPENDENTE do contrato, vinculado a reserva. Token fica em
--    hash (nunca em texto). Itens sao um retrato da reserva no momento da
--    geracao. A confirmacao e registrada uma unica vez (trava otimista em
--    status='pendente'), com opcao escolhida, nome de quem recebeu, observacao,
--    fotos, data/hora e hash do documento.
--    Colunas `kind` e `supersedes_id` deixam a estrutura pronta para o futuro
--    comprovante de DEVOLUCAO, sem implementar essa funcionalidade agora.
-- ============================================================================

CREATE TABLE IF NOT EXISTS contract_categories (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id  INTEGER NOT NULL,
  name        TEXT NOT NULL,
  notes       TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  UNIQUE (company_id, name)
);
CREATE INDEX IF NOT EXISTS idx_contract_categories_company ON contract_categories(company_id);

CREATE TABLE IF NOT EXISTS product_contract_categories (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id           INTEGER NOT NULL,
  product_id           INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  contract_category_id INTEGER NOT NULL REFERENCES contract_categories(id) ON DELETE RESTRICT,
  created_at           TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  UNIQUE (product_id, contract_category_id)
);
CREATE INDEX IF NOT EXISTS idx_pcc_product ON product_contract_categories(product_id);
CREATE INDEX IF NOT EXISTS idx_pcc_category ON product_contract_categories(contract_category_id);
CREATE INDEX IF NOT EXISTS idx_pcc_company ON product_contract_categories(company_id);

CREATE TABLE IF NOT EXISTS contract_clauses (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id  INTEGER NOT NULL,
  title       TEXT NOT NULL,
  content     TEXT NOT NULL,
  kind        TEXT NOT NULL DEFAULT 'geral' CHECK (kind IN ('geral','condicional')),
  sort_order  INTEGER NOT NULL DEFAULT 0,
  active      INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_contract_clauses_company ON contract_clauses(company_id, sort_order);

CREATE TABLE IF NOT EXISTS contract_clause_categories (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id           INTEGER NOT NULL,
  clause_id            INTEGER NOT NULL REFERENCES contract_clauses(id) ON DELETE CASCADE,
  contract_category_id INTEGER NOT NULL REFERENCES contract_categories(id) ON DELETE RESTRICT,
  created_at           TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  UNIQUE (clause_id, contract_category_id)
);
CREATE INDEX IF NOT EXISTS idx_ccc_clause ON contract_clause_categories(clause_id);
CREATE INDEX IF NOT EXISTS idx_ccc_category ON contract_clause_categories(contract_category_id);
CREATE INDEX IF NOT EXISTS idx_ccc_company ON contract_clause_categories(company_id);

-- Snapshot do que foi usado na geracao do contrato (JSON). NULL nos antigos.
ALTER TABLE contracts ADD COLUMN clauses_snapshot TEXT;
ALTER TABLE contracts ADD COLUMN replacements_snapshot TEXT;

CREATE TABLE IF NOT EXISTS delivery_receipts (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id      INTEGER NOT NULL,
  reservation_id  INTEGER NOT NULL REFERENCES reservations(id) ON DELETE CASCADE,
  -- 'entrega' agora; 'devolucao' fica previsto para a evolucao futura
  kind            TEXT NOT NULL DEFAULT 'entrega' CHECK (kind IN ('entrega','devolucao')),
  status          TEXT NOT NULL DEFAULT 'pendente' CHECK (status IN ('pendente','confirmado','cancelado')),
  -- resultado da conferencia (NULL enquanto pendente)
  outcome         TEXT CHECK (outcome IN ('sem_divergencia','divergencia_quantidade','avaria')),
  token_hash      TEXT NOT NULL UNIQUE,
  expires_at      TEXT,
  viewed_at       TEXT,
  confirmed_at    TEXT,
  receiver_name   TEXT,
  notes           TEXT,
  ip_address      TEXT,
  user_agent      TEXT,
  document_hash   TEXT,
  -- retrato dos itens no momento da geracao: nada aqui e recalculado depois
  items_snapshot  TEXT,
  created_by      INTEGER,
  created_at      TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at      TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  -- correcao futura = novo registro apontando para o original (historico)
  supersedes_id   INTEGER REFERENCES delivery_receipts(id)
);
CREATE INDEX IF NOT EXISTS idx_delivery_receipts_company ON delivery_receipts(company_id);
CREATE INDEX IF NOT EXISTS idx_delivery_receipts_reservation ON delivery_receipts(reservation_id, kind);

CREATE TABLE IF NOT EXISTS delivery_receipt_items (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id   INTEGER NOT NULL,
  receipt_id   INTEGER NOT NULL REFERENCES delivery_receipts(id) ON DELETE CASCADE,
  product_id   INTEGER REFERENCES products(id),
  product_name TEXT NOT NULL,
  qty          INTEGER NOT NULL DEFAULT 0,
  sort_order   INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_dri_receipt ON delivery_receipt_items(receipt_id);

CREATE TABLE IF NOT EXISTS delivery_receipt_photos (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id  INTEGER NOT NULL,
  receipt_id  INTEGER NOT NULL REFERENCES delivery_receipts(id) ON DELETE CASCADE,
  file_id     TEXT NOT NULL,
  caption     TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_drp_receipt ON delivery_receipt_photos(receipt_id);
