-- ----------------------------------------------------------------------------
-- 0057 — FINANCEIRO: CATEGORIA DA ENTRADA E CATÁLOGO POR DIREÇÃO
--
-- Duas colunas novas, nenhuma linha existente alterada. O módulo financeiro
-- continua com os MESMOS dois livros do realizado (payments e expenses) e o
-- mesmo livro do previsto (financial_entries); nada é reconstruído.
--
-- 1) payments.category
--
--    Classificação da ENTRADA (receita operacional, aporte de capital,
--    empréstimo recebido, venda de bem...). Nasce NULL e continua NULL nos
--    lançamentos históricos: a tela cai na origem real do dinheiro
--    (reserva, frete, parcela, transferência, estorno, adiantamento) e nada
--    muda para quem já usava o sistema. É texto livre, exatamente como
--    expenses.category — mexer no catálogo nunca reescreve o passado.
--
-- 2) expense_purposes.direction
--
--    O catálogo de finalidades passa a servir as duas direções. O DEFAULT
--    'saida' preserva byte a byte o comportamento atual: toda finalidade que
--    já existe continua sendo finalidade de saída, e as telas que já
--    filtravam por empresa continuam vendo o mesmo conjunto.
--
-- 3) Índices
--
--    O extrato filtra/agrupa por categoria; sem índice isso vira varredura
--    da tabela inteira a cada abertura.
-- ----------------------------------------------------------------------------

ALTER TABLE payments ADD COLUMN category TEXT;

ALTER TABLE expense_purposes ADD COLUMN direction TEXT NOT NULL DEFAULT 'saida';

CREATE INDEX IF NOT EXISTS idx_pay_category ON payments(category);
CREATE INDEX IF NOT EXISTS idx_exp_category ON expenses(category);
