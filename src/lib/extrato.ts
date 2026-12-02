import "server-only";
import { all, one } from "./db";
import { motivoNaoIndependente } from "./lancamentos";

/**
 * Extrato por conta corrente e resumo de saldos.
 *
 * Uma conta tem UM extrato, montado dos dois livros do caixa que o sistema já
 * usa — `payments` (entradas, estornos e os dois lados da transferência) e
 * `expenses` (saídas e o estorno de saída). Não existe tabela de extrato nem
 * saldo guardado: a linha do lançamento é a linha do extrato, e o saldo é
 * sempre inicial + entradas − saídas.
 *
 * O saldo APÓS cada linha é calculado em ordem cronológica a partir do saldo
 * de abertura do período (saldo inicial da conta + tudo que passou antes de
 * "de"). Por isso corrigir a data ou o valor de um lançamento antigo reposiciona
 * a linha e todos os saldos seguintes sem nenhuma rotina de recálculo: nada
 * disso é armazenado.
 *
 * Transferência entre contas aparece nos dois extratos (é dinheiro saindo de
 * uma conta e entrando na outra), marcada como transferência, e NÃO entra em
 * receita nem despesa em nenhum indicador — o resultado do período continua
 * sendo só `transfer_group IS NULL`.
 */

export type TipoMovimento = "entrada" | "saida" | "transferencia";

export type LinhaExtrato = {
  /** Chave estável para o React: "p-12" (pagamento) ou "e-8" (despesa). */
  chave: string;
  fonte: "pagamento" | "despesa";
  id: number;
  data: string;
  descricao: string;
  categoria: string;
  tipo: TipoMovimento;
  /** Assinado: positivo entrou, negativo saiu. */
  valorCents: number;
  /** Saldo da conta DEPOIS desta linha, pela ordem cronológica. */
  saldoCents: number;
  method: string | null;
  origem: string;
  reservaId: number | null;
  reservaNumero: string | null;
  /** Pode ser alterado/excluído pelo financeiro (lançamento independente). */
  editavel: boolean;
  /** Recebimento positivo que ainda não foi estornado. */
  estornavel: boolean;
};

export type Extrato = {
  conta: { id: number; name: string; kind: string; bank: string | null; is_cash_account: number };
  saldoInicialCents: number;
  saldoFinalCents: number;
  entradasCents: number;
  saidasCents: number;
  linhas: LinhaExtrato[];
  /** Categorias presentes no período, para o filtro da tela. */
  categorias: string[];
};

export type FiltroExtrato = {
  contaId: number;
  de: string;
  ate: string;
  tipo?: "todas" | TipoMovimento;
  categoria?: string;
  busca?: string;
  limite?: number;
};

export type ContaResumo = {
  id: number;
  name: string;
  kind: string;
  bank: string | null;
  is_cash_account: number;
  active: number;
  initial_balance_cents: number;
  saldoCents: number;
  entradasCents: number;
  saidasCents: number;
  periodoEntradasCents: number;
  periodoSaidasCents: number;
  movimentos: number;
};

/**
 * Saldos de todas as contas da empresa, com o movimento do período ao lado.
 *
 * Tudo em uma consulta: o cartão precisa do saldo (todas as datas) e do
 * movimento do filtro, e duas idas ao banco por conta seria caro na tela
 * principal do módulo.
 */
export async function resumoContas(
  companyId: number,
  de: string,
  ate: string,
): Promise<{ contas: ContaResumo[]; semConta: number }> {
  const linhas = await all<any>(
    `SELECT a.id, a.name, a.kind, a.bank, a.is_cash_account, a.active,
            a.initial_balance_cents,
            COALESCE((SELECT SUM(p.amount_cents) FROM payments p
                       WHERE p.account_id = a.id AND p.company_id = a.company_id),0) AS mov_entradas,
            COALESCE((SELECT SUM(x.amount_cents) FROM expenses x
                       WHERE x.account_id = a.id AND x.company_id = a.company_id),0) AS mov_saidas,
            COALESCE((SELECT SUM(p.amount_cents) FROM payments p
                       WHERE p.account_id = a.id AND p.company_id = a.company_id
                         AND p.paid_at BETWEEN ? AND ?),0) AS periodo_entradas,
            COALESCE((SELECT SUM(x.amount_cents) FROM expenses x
                       WHERE x.account_id = a.id AND x.company_id = a.company_id
                         AND x.date BETWEEN ? AND ?),0) AS periodo_saidas,
            (SELECT COUNT(*) FROM payments p WHERE p.account_id = a.id AND p.company_id = a.company_id)
              + (SELECT COUNT(*) FROM expenses x WHERE x.account_id = a.id AND x.company_id = a.company_id) AS movimentos
       FROM financial_accounts a
      WHERE a.company_id = ?
      ORDER BY a.active DESC, a.name COLLATE NOCASE`,
    [de, ate, de, ate, companyId],
  );

  const contas: ContaResumo[] = linhas.map((l: any) => ({
    id: Number(l.id),
    name: l.name,
    kind: l.kind,
    bank: l.bank,
    is_cash_account: Number(l.is_cash_account) || 0,
    active: Number(l.active) || 0,
    initial_balance_cents: Number(l.initial_balance_cents) || 0,
    saldoCents: (Number(l.initial_balance_cents) || 0) + Number(l.mov_entradas) - Number(l.mov_saidas),
    entradasCents: Number(l.mov_entradas) || 0,
    saidasCents: Number(l.mov_saidas) || 0,
    periodoEntradasCents: Number(l.periodo_entradas) || 0,
    periodoSaidasCents: Number(l.periodo_saidas) || 0,
    movimentos: Number(l.movimentos) || 0,
  }));

  /* Movimento sem conta não entra em saldo nenhum. Contar aqui deixa a tela
     honesta, em vez de o total simplesmente não fechar com a soma dos livros. */
  const semConta = await one<{ total: number }>(
    `SELECT (
       (SELECT COUNT(*) FROM payments WHERE company_id = ? AND account_id IS NULL AND paid_at BETWEEN ? AND ?)
       + (SELECT COUNT(*) FROM expenses WHERE company_id = ? AND account_id IS NULL AND date BETWEEN ? AND ?)
     ) AS total`,
    [companyId, de, ate, companyId, de, ate],
  );

  return { contas, semConta: Number(semConta?.total ?? 0) };
}

/** Categoria exibida de uma entrada: a gravada, ou a origem real do dinheiro. */
function categoriaDaEntrada(p: any): string {
  if (p.category) return String(p.category);
  if (p.transfer_group) return "Transferência";
  if (p.refund_of_payment_id) return "Estorno";
  if (p.notes === "Adiantamento") return "Adiantamento";
  if (p.entry_id) return "Recebimento de parcela";
  if (p.reservation_id || p.freight_id) return "Recebimento";
  return "Receita";
}

/** De onde veio a linha, em texto curto para o extrato. */
function origemDaEntrada(p: any): string {
  if (p.transfer_group) return "Transferência entre contas";
  if (p.refund_of_payment_id) return "Estorno";
  if (p.reservation_number) return `Reserva ${p.reservation_number}`;
  if (p.freight_number) return `Frete ${p.freight_number}`;
  if (p.entry_id) return "Baixa de parcela";
  return "Lançamento manual";
}

function origemDaSaida(x: any): string {
  if (x.purchase_id) return "Compra";
  if (x.entry_number) return `Parcela ${x.entry_number}`;
  if (x.status === "estorno") return "Estorno de saída";
  return "Lançamento manual";
}

/**
 * Extrato completo de uma conta no período, com saldo de abertura e de
 * fechamento. Devolve null quando a conta não existe NESTA empresa.
 */
export async function extratoDaConta(f: FiltroExtrato, companyId: number): Promise<Extrato | null> {
  const conta = await one<any>(
    `SELECT id, name, kind, bank, is_cash_account, initial_balance_cents
       FROM financial_accounts WHERE id = ? AND company_id = ?`,
    [f.contaId, companyId],
  );
  if (!conta) return null;

  const de = f.de;
  const ate = f.ate;
  const inicial = Number(conta.initial_balance_cents) || 0;

  const [pagamentos, despesas, antes] = await Promise.all([
    all<any>(
      `SELECT p.id, p.amount_cents, p.paid_at, p.method, p.notes, p.category,
              p.transfer_group, p.refund_of_payment_id, p.entry_id,
              p.reservation_id, r.number AS reservation_number,
              p.freight_id, f.number AS freight_number
         FROM payments p
         LEFT JOIN reservations r ON r.id = p.reservation_id
         LEFT JOIN freights f ON f.id = p.freight_id
        WHERE p.company_id = ? AND p.account_id = ? AND p.paid_at BETWEEN ? AND ?
        ORDER BY p.paid_at, p.id`,
      [companyId, f.contaId, de, ate],
    ),
    all<any>(
      `SELECT x.id, x.amount_cents, x.date, x.method, x.description, x.category, x.status,
              x.entry_id, x.purchase_id, e.number AS entry_number
         FROM expenses x
         LEFT JOIN financial_entries e ON e.id = x.entry_id
        WHERE x.company_id = ? AND x.account_id = ? AND x.date BETWEEN ? AND ?
        ORDER BY x.date, x.id`,
      [companyId, f.contaId, de, ate],
    ),
    one<{ entradas: number; saidas: number }>(
      `SELECT
         COALESCE((SELECT SUM(amount_cents) FROM payments
                    WHERE company_id = ? AND account_id = ? AND paid_at < ?),0) AS entradas,
         COALESCE((SELECT SUM(amount_cents) FROM expenses
                    WHERE company_id = ? AND account_id = ? AND date < ?),0) AS saidas`,
      [companyId, f.contaId, de, companyId, f.contaId, de],
    ),
  ]);

  /* Saldo de abertura = saldo inicial da conta + tudo que passou antes do
     período. A partir dele cada linha em ordem cronológica fecha o "saldo
     após a movimentação" — sem nenhum total guardado. */
  let saldoCorrente = inicial + Number(antes?.entradas ?? 0) - Number(antes?.saidas ?? 0);
  const saldoInicial = saldoCorrente;
  let entradas = 0;
  let saidas = 0;

  const eventos: Omit<LinhaExtrato, "saldoCents">[] = [];

  for (const p of pagamentos) {
    const valor = Number(p.amount_cents) || 0;
    const transferencia = p.transfer_group != null;
    const independente = motivoNaoIndependente(p) === null;
    const estornado = p.refund_of_payment_id != null;
    eventos.push({
      chave: `p-${p.id}`,
      fonte: "pagamento",
      id: Number(p.id),
      data: p.paid_at,
      descricao: p.notes || (valor > 0 ? "Entrada" : "Saída"),
      categoria: categoriaDaEntrada(p),
      tipo: transferencia ? "transferencia" : valor > 0 ? "entrada" : "saida",
      valorCents: valor,
      method: p.method ?? null,
      origem: origemDaEntrada(p),
      reservaId: p.reservation_id ?? null,
      reservaNumero: p.reservation_number ?? null,
      editavel: independente && !estornado && valor > 0,
      estornavel: !transferencia && !estornado && valor > 0,
    });
  }

  for (const x of despesas) {
    /* expenses guarda a saída como valor POSITIVO; o estorno de saída é uma
       linha negativa (reverseExpense). No extrato o sinal é o do caixa. */
    const valor = -Number(x.amount_cents);
    eventos.push({
      chave: `e-${x.id}`,
      fonte: "despesa",
      id: Number(x.id),
      data: x.date,
      descricao: x.description || x.category || "Saída",
      categoria: x.category || "Outros",
      tipo: valor > 0 ? "entrada" : "saida",
      valorCents: valor,
      method: x.method ?? null,
      origem: origemDaSaida(x),
      reservaId: null,
      reservaNumero: null,
      editavel: Number(x.amount_cents) > 0 && x.status !== "estorno",
      estornavel: false,
    });
  }

  eventos.sort((a, b) => (a.data === b.data ? a.chave.localeCompare(b.chave) : a.data < b.data ? -1 : 1));

  const cronologico: LinhaExtrato[] = eventos.map((e) => {
    saldoCorrente += e.valorCents;
    if (e.tipo === "entrada") entradas += e.valorCents;
    if (e.tipo === "saida") saidas += -e.valorCents;
    return { ...e, saldoCents: saldoCorrente };
  });

  const categorias = [...new Set(cronologico.map((l) => l.categoria))].sort((a, b) => a.localeCompare(b, "pt-BR"));

  /* Filtros da tela: tipo, categoria e busca por descrição. O saldo EXIBIDO em
     cada linha continua sendo o real (calculado acima), mesmo com filtro. */
  const busca = String(f.busca ?? "").trim().toLowerCase();
  const filtradas = cronologico.filter((l) => {
    if (f.tipo && f.tipo !== "todas" && l.tipo !== f.tipo) return false;
    if (f.categoria && f.categoria !== "todas" && l.categoria !== f.categoria) return false;
    if (busca && !`${l.descricao} ${l.origem} ${l.categoria}`.toLowerCase().includes(busca)) return false;
    return true;
  });

  // Mais recente primeiro, limitado: um extrato de anos não precisa rolar tudo.
  const limite = Math.max(1, f.limite ?? 400);
  const linhas = filtradas.slice(-limite).reverse();

  return {
    conta: {
      id: Number(conta.id),
      name: conta.name,
      kind: conta.kind,
      bank: conta.bank,
      is_cash_account: Number(conta.is_cash_account) || 0,
    },
    saldoInicialCents: saldoInicial,
    saldoFinalCents: saldoCorrente,
    entradasCents: entradas,
    saidasCents: saidas,
    linhas,
    categorias,
  };
}
