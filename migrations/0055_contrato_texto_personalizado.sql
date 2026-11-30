-- ============================================================================
-- 0055 — TEXTO DO CONTRATO: GERADO PELO MODELO x PERSONALIZADO PELO USUARIO
-- ----------------------------------------------------------------------------
-- Problema real: contracts.body guardava os dois estados no mesmo campo. A
-- regeneracao ("Regerar Texto") reescrevia body a partir do modelo e apagava,
-- sem aviso, a edicao manual feita pelo operador — e a primeira abertura do
-- link publico tambem reescrevia body com o modelo digital por cima do texto
-- editado.
--
-- Esta migration so ADICIONA colunas: nada e reconstruido, nenhuma linha e
-- tocada e contratos antigos continuam com NULL exatamente como antes.
--
--   * body_generated: o ultimo texto produzido pelo MODELO (impressao ou
--     digital). Serve de referencia: enquanto body for igual a ele, o contrato
--     nao foi personalizado e pode ser regerado por inteiro.
--   * body_manual_at: quando o operador salvou o texto a mao. Preenchido, a
--     regeneracao e a primeira abertura do link publico NAO sobrescrevem body.
--
-- Contratos anteriores ficam com os dois campos NULL e seguem o comportamento
-- de sempre: body e tratado como texto do modelo. Nenhum conteudo muda.
-- ============================================================================

ALTER TABLE contracts ADD COLUMN body_generated TEXT;
ALTER TABLE contracts ADD COLUMN body_manual_at TEXT;
