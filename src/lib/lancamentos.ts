import "server-only";
import { all, batch, insert, one, run } from "./db";
import { validarData } from "./pagar";
import { excluirPagamento, type ResultadoOperacao } from "./estornos";

/**
 * Lançamentos manuais independentes de locação, frete ou compra.
 *
 * O módulo não cria livro novo: entrada manual é uma linha em `payments` e
 * saída manual é uma linha em `expenses` — exatamente os livros do caixa que
 * o sistema já usa desde o início. O que muda é só a ORIGEM do registro
 * (nenhuma reserva, frete, parcela ou compra apontada) e a categoria.
 *
 * Por que isso importa: saldo de conta é sempre recalculado
 * (inicial + entradas − saídas), então todo lançamento feito aqui aparece no
 * extrato e no saldo sem nenhum campo derivado a ser corrigido. E porque as
 * telas de reserva/frete/contrato leem esses mesmos livros, um aporte ou uma
 * despesa administrativa nunca altera o financeiro de uma locação.
 *
 * As travas de origem são explícitas em `motivoNaoIndependente`: uma linha
 * nascida em outro módulo (pagamento de reserva, baixa de parcela, lado de
 * transferência, estorno) NÃO é editável nem excluível por aqui. Cada fluxo
 * tem sua própria regra, e duplicá-la no financeiro é como os sistemas
 * financeiros perdem a conciliação.
 */

/**
 * Categorias iniciais de entrada.
 *
 * São apenas sugestões de tela: o valor escolhido é gravado como texto em
 * `payments.category` (mesmo contrato de expenses.category), então renomear
 * ou remover do catálogo nunca reescreve um lançamento antigo. Categorias
 * personalizadas são criadas em Financeiro › Nova entrada e ficam no catálogo
 * `expense_purposes` com direction='entrada'.
 */
export const CATEGORIAS_ENTRADA = [
  "Receita operacional",
  "Receita extraordinária",
  "Aporte de capital",
  "Empréstimo recebido",
  "Venda de bem",
  "Outras entradas",
] as const;

export type DadosMovimento = {
  descricao: string;
  /** Centavos inteiros, sempre positivo. */
  valorCents: number;
  /** Data efetiva da movimentação (YYYY-MM-DD). */
  data: string;
  /** Conta do caixa; null = dinheiro fora das contas cadastradas. */
  contaId: number | null;
  categoria: string;
  observacao?: string | null;
  method: string;
  /** Reserva vinculada (opcional, só informativa em saídas). */
  reservationId?: number | null;
  userId: number;
  companyId: number;
};

/**
 * Descrição + observação convivem em `notes` separadas por " | " — o mesmo
 * formato que a transferência entre contas já usa, então o extrato e os
 * relatórios mostram a linha inteira sem coluna nova de descrição.
 */
export function notasDoMovimento(descricao: string, observacao?: string | null): string {
  const base = String(descricao ?? "").trim();
  const obs = String(observacao ?? "").trim();
  return (base + (obs ? ` | ${obs}` : "")).slice(0, 200);
}

/** Caminho inverso de notasDoMovimento, para o formulário de edição. */
export function separarNotas(notes: string | null | undefined): { descricao: string; observacao: string } {
  const texto = String(notes ?? "");
  const i = texto.indexOf(" | ");
  return i >= 0
    ? { descricao: texto.slice(0, i), observacao: texto.slice(i + 3) }
    : { descricao: texto, observacao: "" };
}

/** Regras mínimas de um lançamento manual. Devolve o primeiro erro, ou null. */
export function validarMovimento(d: Pick<DadosMovimento, "descricao" | "valorCents" | "data">): string | null {
  if (!String(d.descricao ?? "").trim()) return "Informe a descrição da movimentação.";
  if (!Number.isInteger(d.valorCents) || d.valorCents <= 0) {
    return "Informe um valor maior que zero (em centavos, sem fração de centavo).";
  }
  return validarData(d.data, "data da movimentação");
}

/**
 * A conta existe E é da empresa da sessão?
 *
 * Sem isto, um id adulterado no formulário vincularia o lançamento ao caixa
 * de outra empresa: o saldo alheio mudaria e o próprio extrato local ficaria
 * sem a linha. Conta de outro tenant simplesmente "não existe".
 */
export async function contaDaEmpresa(
  contaId: number | null | undefined,
  companyId: number,
): Promise<string | null> {
  if (!contaId) return null;
  const c = await one<{ id: number }>(
    `SELECT id FROM financial_accounts WHERE id = ? AND company_id = ?`,
    [contaId, companyId],
  );
  return c ? null : "Conta não encontrada nesta empresa.";
}

/** Reserva só existe se for DESTA empresa (vínculo informativo da saída). */
async function reservaDaEmpresa(
  reservationId: number | null | undefined,
  companyId: number,
): Promise<string | null> {
  if (!reservationId) return null;
  const r = await one<{ id: number }>(`SELECT id FROM reservations WHERE id = ? AND company_id = ?`, [
    reservationId,
    companyId,
  ]);
  return r ? null : "Reserva não encontrada nesta empresa.";
}

type LinhaCaixa = {
  amount_cents: number;
  reservation_id: number | null;
  freight_id: number | null;
  entry_id: number | null;
  transfer_group: string | null;
  refund_of_payment_id: number | null;
};

/**
 * Por que esta linha de `payments` NÃO pode ser editada/excluída pelo
 * financeiro? Devolve null quando é um lançamento independente (editável).
 *
 * Função pura de propósito: a tela usa para decidir o que mostrar e o
 * servidor usa como barreira antes de gravar — a mesma regra nos dois lados,
 * e testável sem banco.
 */
export function motivoNaoIndependente(p: LinhaCaixa): string | null {
  if (p.transfer_group != null) {
    return "Esta linha é um lado de transferência entre contas. Edite ou exclua em Transferências.";
  }
  if (p.refund_of_payment_id != null) {
    return "Este lançamento é um estorno (devolução). O histórico é preservado; registre um novo lançamento se precisar.";
  }
  if (p.amount_cents <= 0) {
    return "Lançamentos negativos são estornos e não podem ser editados nem excluídos.";
  }
  if (p.entry_id != null) {
    return "Este recebimento é a baixa de uma parcela. Ajuste pela conta a receber correspondente ou estorne o recebimento.";
  }
  if (p.reservation_id != null) {
    return "Este recebimento pertence a uma reserva. Corrija pela tela da reserva, para não desalinhar contrato e pagamentos.";
  }
  if (p.freight_id != null) {
    return "Este recebimento pertence a um frete. Corrija pela tela do frete.";
  }
  return null;
}

/** Categorias de entrada disponíveis: as personalizadas + as sugestões padrão. */
export async function categoriasEntrada(companyId: number): Promise<string[]> {
  const custom = await all<{ name: string }>(
    `SELECT name FROM expense_purposes
      WHERE company_id = ? AND active = 1 AND direction = 'entrada'
      ORDER BY name COLLATE NOCASE`,
    [companyId],
  );
  const nomes: string[] = [...CATEGORIAS_ENTRADA];
  for (const c of custom) {
    if (!nomes.some((n) => n.toLowerCase() === c.name.toLowerCase())) nomes.push(c.name);
  }
  return nomes;
}

/**
 * Entrada manual: uma linha POSITIVA em payments, sem reserva/frete/parcela.
 *
 * A categoria vai para a coluna nova; a descrição (e a observação opcional)
 * vão para `notes`, o campo que todas as telas já exibem.
 */
export async function criarEntradaManual(
  d: DadosMovimento,
): Promise<{ id: number | null; erro: string | null }> {
  const erro = validarMovimento(d) ?? (await contaDaEmpresa(d.contaId, d.companyId));
  if (erro) return { id: null, erro };

  const id = await insert(
    `INSERT INTO payments
       (reservation_id, freight_id, amount_cents, method, paid_at, notes, category, account_id, created_by, company_id)
     VALUES (NULL,NULL,?,?,?,?,?,?,?,?)`,
    [
      d.valorCents,
      d.method || "pix",
      d.data,
      notasDoMovimento(d.descricao, d.observacao),
      String(d.categoria ?? "").trim() || "Outras entradas",
      d.contaId ?? null,
      d.userId,
      d.companyId,
    ],
  );
  return { id: id > 0 ? id : null, erro: id > 0 ? null : "A entrada não foi gravada. Nada foi lançado." };
}

/** Saída manual: uma linha em expenses, sem parcela/compra vinculada. */
export async function criarSaidaManual(
  d: DadosMovimento,
): Promise<{ id: number | null; erro: string | null }> {
  const erro =
    validarMovimento(d) ??
    (await contaDaEmpresa(d.contaId, d.companyId)) ??
    (await reservaDaEmpresa(d.reservationId, d.companyId));
  if (erro) return { id: null, erro };

  const id = await insert(
    `INSERT INTO expenses
       (date, category, description, amount_cents, method, reservation_id, status, account_id, created_by, company_id)
     VALUES (?,?,?,?,?,?,'pago',?,?,?)`,
    [
      d.data,
      String(d.categoria ?? "").trim() || "Outros",
      notasDoMovimento(d.descricao, d.observacao),
      d.valorCents,
      d.method || "pix",
      d.reservationId ?? null,
      d.contaId ?? null,
      d.userId,
      d.companyId,
    ],
  );
  return { id: id > 0 ? id : null, erro: id > 0 ? null : "A saída não foi gravada. Nada foi lançado." };
}

/**
 * Edita um lançamento de entrada INDEPENDENTE.
 *
 * Valor e data mudam o saldo e o extrato sozinhos, porque nenhum dos dois é
 * guardado: o saldo é a soma dos lançamentos e o período é filtrado pela data
 * do próprio registro. Não existe "saldo histórico" a recalcular à mão.
 *
 * O UPDATE repete as condições de independência no WHERE: duas requisições
 * concorrentes (ou uma reserva criada no meio) nunca editam por engano uma
 * linha que passou a ter origem em outro módulo.
 */
export async function editarEntradaManual(
  paymentId: number,
  companyId: number,
  d: DadosMovimento,
): Promise<string | null> {
  const p = await one<LinhaCaixa & { id: number }>(
    `SELECT id, amount_cents, reservation_id, freight_id, entry_id, transfer_group, refund_of_payment_id
       FROM payments WHERE id = ? AND company_id = ?`,
    [paymentId, companyId],
  );
  if (!p) return "Lançamento não encontrado.";

  const motivo = motivoNaoIndependente(p);
  if (motivo) return motivo;

  const erro = validarMovimento(d) ?? (await contaDaEmpresa(d.contaId, companyId));
  if (erro) return erro;

  // estorno já emitido para este recebimento: o original é histórico
  const estornado = await one<{ id: number }>(
    `SELECT id FROM payments WHERE refund_of_payment_id = ? AND company_id = ?`,
    [paymentId, companyId],
  );
  if (estornado) return "Este recebimento já foi estornado e faz parte do histórico; não pode ser editado.";

  const r = await run(
    `UPDATE payments
        SET amount_cents = ?, paid_at = ?, account_id = ?, method = ?, category = ?, notes = ?
      WHERE id = ? AND company_id = ?
        AND reservation_id IS NULL AND freight_id IS NULL AND entry_id IS NULL
        AND transfer_group IS NULL AND refund_of_payment_id IS NULL AND amount_cents > 0`,
    [
      d.valorCents,
      d.data,
      d.contaId ?? null,
      d.method || "pix",
      String(d.categoria ?? "").trim() || "Outras entradas",
      notasDoMovimento(d.descricao, d.observacao),
      paymentId,
      companyId,
    ],
  );
  if (!r.meta.changes) {
    return "O lançamento foi alterado por outra operação. Atualize a página e confira o extrato.";
  }
  return null;
}

/**
 * Status de uma parcela a PAGAR a partir do que já saiu do caixa.
 *
 * Espelho da regra de estornos.ts para o outro livro: o status é só um retrato
 * da soma de expenses ligados à parcela, recalculado no MESMO batch da
 * alteração/exclusão — nunca uma verdade separada do caixa.
 */
const RECALCULAR_PARCELA_PAGAR = `UPDATE financial_entries
   SET status = CASE
         WHEN COALESCE((SELECT SUM(x.amount_cents) FROM expenses x WHERE x.entry_id = financial_entries.id), 0) >= financial_entries.amount_cents
           THEN 'quitada' ELSE 'aberta' END,
       updated_at = datetime('now','localtime')
 WHERE id = ? AND company_id = ? AND status <> 'cancelada'`;

type LinhaDespesa = {
  id: number;
  amount_cents: number;
  status: string | null;
  entry_id: number | null;
  purchase_id: number | null;
};

/** Saída estornada (linha negativa) é história: não se edita nem se apaga. */
function motivoSaidaIntocavel(e: LinhaDespesa): string | null {
  if (e.amount_cents < 0 || e.status === "estorno") {
    return "Este lançamento é um estorno de saída. O histórico é preservado; registre uma nova saída se precisar.";
  }
  return null;
}

/**
 * Edita uma saída (manual ou baixa de conta a pagar).
 *
 * Quando a saída é a baixa de uma parcela, o status da parcela é recalculado
 * no mesmo batch: corrigir um valor não pode deixar a parcela "quitada" com
 * dinheiro faltando (nem o contrário).
 */
export async function editarSaidaManual(
  expenseId: number,
  companyId: number,
  d: DadosMovimento,
): Promise<string | null> {
  const e = await one<LinhaDespesa>(
    `SELECT id, amount_cents, status, entry_id, purchase_id FROM expenses WHERE id = ? AND company_id = ?`,
    [expenseId, companyId],
  );
  if (!e) return "Saída não encontrada.";

  const motivo = motivoSaidaIntocavel(e);
  if (motivo) return motivo;

  const erro =
    validarMovimento(d) ??
    (await contaDaEmpresa(d.contaId, companyId)) ??
    (await reservaDaEmpresa(d.reservationId, companyId));
  if (erro) return erro;

  const statements: { sql: string; params: any[] }[] = [
    {
      sql: `UPDATE expenses
               SET date = ?, category = ?, description = ?, amount_cents = ?, method = ?, account_id = ?,
                   reservation_id = COALESCE(?, reservation_id)
             WHERE id = ? AND company_id = ? AND amount_cents > 0 AND COALESCE(status,'') <> 'estorno'`,
      params: [
        d.data,
        String(d.categoria ?? "").trim() || "Outros",
        notasDoMovimento(d.descricao, d.observacao),
        d.valorCents,
        d.method || "pix",
        d.contaId ?? null,
        d.reservationId ?? null,
        expenseId,
        companyId,
      ],
    },
  ];
  if (e.entry_id) statements.push({ sql: RECALCULAR_PARCELA_PAGAR, params: [e.entry_id, companyId] });

  const rs = await batch(statements);
  if (!Number(rs[0]?.meta?.changes ?? 0)) {
    return "A saída já foi alterada ou estornada. Atualize a página e confira o extrato.";
  }
  return null;
}

/**
 * Exclui uma saída registrada por engano.
 *
 * Transação única com o recálculo da parcela vinculada (quando existe): ou a
 * saída sai e a parcela reabre, ou nada muda. A linha negativa de estorno não
 * passa por aqui — ela é história.
 */
export async function excluirSaidaManual(expenseId: number, companyId: number): Promise<string | null> {
  const e = await one<LinhaDespesa>(
    `SELECT id, amount_cents, status, entry_id, purchase_id FROM expenses WHERE id = ? AND company_id = ?`,
    [expenseId, companyId],
  );
  if (!e) return "Saída não encontrada.";

  const motivo = motivoSaidaIntocavel(e);
  if (motivo) return motivo;

  const statements: { sql: string; params: any[] }[] = [
    {
      sql: `DELETE FROM expenses
             WHERE id = ? AND company_id = ? AND amount_cents > 0 AND COALESCE(status,'') <> 'estorno'`,
      params: [expenseId, companyId],
    },
  ];
  if (e.entry_id) statements.push({ sql: RECALCULAR_PARCELA_PAGAR, params: [e.entry_id, companyId] });

  const rs = await batch(statements);
  if (!Number(rs[0]?.meta?.changes ?? 0)) {
    return "A saída não foi excluída porque já foi alterada. Atualize a página e confira o extrato.";
  }
  return null;
}

/**
 * Exclui uma entrada INDEPENDENTE reutilizando o fluxo de estornos.ts, que já
 * remove o comprovante, recalcula a parcela e é protegido contra concorrência.
 * A diferença é só a barreira de origem: linha de reserva/frete/parcela/
 * transferência/estorno é recusada aqui, com a mensagem do módulo certo.
 */
export async function excluirEntradaManual(
  paymentId: number,
  companyId: number,
): Promise<ResultadoOperacao> {
  const p = await one<LinhaCaixa & { id: number }>(
    `SELECT id, amount_cents, reservation_id, freight_id, entry_id, transfer_group, refund_of_payment_id
       FROM payments WHERE id = ? AND company_id = ?`,
    [paymentId, companyId],
  );
  if (!p) return { erro: "Lançamento não encontrado." };

  const motivo = motivoNaoIndependente(p);
  if (motivo) return { erro: motivo };

  return excluirPagamento({ paymentId, companyId });
}
