import "server-only";
import { all, insert, nextNumber, nextNumbers, one, run, scalar } from "./db";
import { montarParcelas, situacaoParcela } from "./financeiro";
import { validarDataPrevista, validarValorAdiantamento } from "./adiantamento";
import { money, today } from "./format";
import { settingsDaEmpresa } from "./settings";
import { descontoDePct, pctDigitado } from "./desconto";

/**
 * Contas a receber.
 *
 * Uma locacao de R$2.000 em 4x nao e R$2.000 em caixa: sao quatro previsoes.
 * Cada parcela vira uma linha em financial_entries; o dinheiro so aparece
 * quando um pagamento e registrado em payments, que continua sendo o unico
 * livro de entradas do sistema.
 *
 * Nada aqui altera reservas ou fretes: o modulo apenas le o total deles e
 * cria as previsoes correspondentes.
 */

export type OrigemRecebivel =
  | { tipo: "locacao"; reservationId: number }
  | { tipo: "frete"; freightId: number };

/**
 * Escopo de empresa das leituras do livro.
 *
 * As telas passam o company_id do contexto autenticado; quem nao passa
 * (cron, testes, rotinas internas) resolve pela sessao/empresa padrao via
 * tenantCompanyId — nunca por parametro vindo do cliente.
 */
async function empresa(companyId?: number): Promise<number> {
  if (companyId !== undefined) return companyId;
  const { tenantCompanyId } = await import("./tenant");
  return await tenantCompanyId();
}

/** Quanto ja foi recebido de uma parcela, somado dos pagamentos ligados a ela. */
export async function recebidoDaParcela(entryId: number): Promise<number> {
  return await scalar<number>(`SELECT COALESCE(SUM(amount_cents),0) FROM payments WHERE entry_id = ?`, [entryId]);
}

/**
 * Cria (ou refaz) as parcelas a receber de uma reserva ou frete.
 *
 * Recusa refazer quando alguma parcela ja tem recebimento, pelo mesmo motivo
 * das compras: reconstruir apagaria dinheiro registrado.
 */
export async function gerarRecebiveis(
  origem: OrigemRecebivel,
  opts: { parcelas: number; primeiroVencimento: string; accountId?: number | null; userId?: number },
): Promise<string | null> {
  const ehLocacao = origem.tipo === "locacao";
  const idOrigem = ehLocacao ? origem.reservationId : origem.freightId;
  const coluna = ehLocacao ? "reservation_id" : "freight_id";

  const doc = ehLocacao
    ? await one<any>(
        `SELECT r.id, r.number, r.total_cents, r.customer_id, r.company_id, c.name AS customer_name
           FROM reservations r JOIN customers c ON c.id = r.customer_id WHERE r.id = ?`,
        [idOrigem],
      )
    : await one<any>(
        `SELECT f.id, f.number, f.amount_cents AS total_cents, f.customer_id, f.company_id, c.name AS customer_name
           FROM freights f LEFT JOIN customers c ON c.id = f.customer_id WHERE f.id = ?`,
        [idOrigem],
      );
  if (!doc) return "Registro não encontrado.";

  const recebido = await scalar<number>(
    `SELECT COALESCE(SUM(p.amount_cents),0) FROM payments p
       JOIN financial_entries e ON e.id = p.entry_id
      WHERE e.${coluna} = ?`,
    [idOrigem],
  );
  if (recebido > 0) {
    return "Já existe recebimento lançado nestas parcelas. Estorne antes de refazer o parcelamento.";
  }

  // sinal ou entrada lancados antes do parcelamento ja sao dinheiro em caixa;
  // parcelar o total cheio faria a previsao contar esse dinheiro de novo
  const jaRecebido = await scalar<number>(
    `SELECT COALESCE(SUM(amount_cents),0) FROM payments WHERE ${coluna} = ? AND entry_id IS NULL`,
    [idOrigem],
  );
  // um adiantamento agendado (ainda nao confirmado) tambem ja e uma promessa
  // sobre este dinheiro: parcelar o total cheio por cima duplicaria a previsao
  const jaAgendadoAdiantamento = ehLocacao
    ? await scalar<number>(
        `SELECT COALESCE(SUM(amount_cents),0) FROM financial_entries
          WHERE reservation_id = ? AND category = 'Adiantamento' AND status = 'aberta'`,
        [idOrigem],
      )
    : 0;
  const aParcelar = doc.total_cents - jaRecebido - jaAgendadoAdiantamento;

  // o adiantamento tem sua propria secao, com suas proprias acoes de
  // confirmar/editar/cancelar e a trava contra dupla confirmacao; refazer o
  // parcelamento nunca pode apaga-lo por baixo dos panos
  await run(
    `DELETE FROM financial_entries WHERE ${coluna} = ? AND direction = 'receber'
       AND (category IS NULL OR category <> 'Adiantamento')`,
    [idOrigem],
  );
  if (doc.total_cents <= 0) return null;
  if (aParcelar <= 0) {
    return jaAgendadoAdiantamento > 0
      ? `Nada a parcelar: ${money(jaRecebido)} já recebidos e ${money(jaAgendadoAdiantamento)} agendados de adiantamento cobrem o total de ${money(doc.total_cents)}.`
      : `Nada a parcelar: ${money(jaRecebido)} já recebidos cobrem o total de ${money(doc.total_cents)}.`;
  }

  const parcelas = montarParcelas(aParcelar, opts.parcelas, opts.primeiroVencimento);
  // numeros gerados de uma vez (uma leitura), em vez de um SELECT por parcela
  const numeros = await nextNumbers("financial_entries", "REC", parcelas.length);
  // empresa da parcela = empresa da ORIGEM (reserva/frete), nunca da sessão
  const companyId = doc.company_id;
  let i = 0;
  for (const p of parcelas) {
    const numero = numeros[i++];
    await insert(
      `INSERT INTO financial_entries
        (number, direction, origin, customer_id, ${coluna}, category, description,
         amount_cents, due_date, installment, installments_total, account_id, created_by, company_id)
       VALUES (?,'receber',?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        numero,
        ehLocacao ? "locacao" : "frete",
        doc.customer_id,
        idOrigem,
        ehLocacao ? "Locacao" : "Frete",
        `${doc.number}${parcelas.length > 1 ? ` ${p.installment}/${p.installments_total}` : ""}` +
          (doc.customer_name ? ` - ${doc.customer_name}` : ""),
        p.amount_cents,
        p.due_date,
        p.installment,
        p.installments_total,
        opts.accountId ?? null,
        opts.userId ?? null,
        companyId,
      ],
    );
  }
  return null;
}

const ENTRY_SELECT = `
  SELECT e.*,
         COALESCE((SELECT SUM(p.amount_cents) FROM payments p WHERE p.entry_id = e.id),0) AS recebido_cents,
         COALESCE((SELECT SUM(x.amount_cents) FROM expenses x WHERE x.entry_id = e.id),0) AS pago_cents,
         c.name AS customer_name, s.name AS supplier_name,
         r.number AS reservation_number, f.number AS freight_number, pu.number AS purchase_number
    FROM financial_entries e
    LEFT JOIN customers c ON c.id = e.customer_id
    LEFT JOIN suppliers s ON s.id = e.supplier_id
    LEFT JOIN reservations r ON r.id = e.reservation_id
    LEFT JOIN freights f ON f.id = e.freight_id
    LEFT JOIN purchases pu ON pu.id = e.purchase_id`;

/** Parcelas de uma reserva ou frete. */
/**
 * Parcelas do parcelamento comum de uma reserva ou frete.
 *
 * Exclui o adiantamento de proposito: ele tem sua propria secao e suas
 * proprias acoes de confirmar/editar/cancelar, com a trava contra dupla
 * confirmacao. Se aparecesse aqui tambem, o mesmo lancamento teria dois
 * botoes de "receber" em dois formularios diferentes — e o formulario de
 * parcela comum nao tem essa trava, porque nunca precisou dela.
 */
export async function recebiveisDe(origem: OrigemRecebivel, companyId?: number) {
  const coluna = origem.tipo === "locacao" ? "reservation_id" : "freight_id";
  const id = origem.tipo === "locacao" ? origem.reservationId : origem.freightId;
  const cid = await empresa(companyId);
  return await all<any>(
    `${ENTRY_SELECT} WHERE e.company_id = ? AND e.${coluna} = ? AND e.direction = 'receber'
       AND (e.category IS NULL OR e.category <> 'Adiantamento')
     ORDER BY e.installment`,
    [cid, id],
  );
}

export type FiltroEntries = {
  direction: "receber" | "pagar";
  situacao?: "todas" | "abertas" | "vencidas" | "quitadas";
  de?: string;
  ate?: string;
  busca?: string;
  limite?: number;
};

/** Lista de parcelas com a situacao ja resolvida, para as telas de consulta. */
export async function listarEntries(f: FiltroEntries, companyId?: number) {
  /* A condicao de empresa e a PRIMEIRA do `where` dinamico: o filtro de
     escopo nunca pode ficar de fora, qualquer que seja o resto. */
  const where: string[] = ["e.company_id = ?"];
  const params: any[] = [await empresa(companyId)];
  where.push("e.direction = ?");
  params.push(f.direction);
  /* Reserva cancelada nao e divida ativa: as parcelas a RECEBER dela saem das
     telas de cobranca. O registro continua no banco (nada e apagado) e volta a
     aparecer se a reserva for reativada. Contas a pagar nao sao afetadas. */
  where.push("(e.direction <> 'receber' OR COALESCE(r.status, '') <> 'cancelada')");

  if (f.de && f.ate) {
    where.push("e.due_date BETWEEN ? AND ?");
    params.push(f.de, f.ate);
  }
  if (f.busca) {
    where.push("(e.number LIKE ? OR e.description LIKE ? OR c.name LIKE ? OR s.name LIKE ?)");
    const like = `%${f.busca}%`;
    params.push(like, like, like, like);
  }

  const rows = await all<any>(
    `${ENTRY_SELECT} WHERE ${where.join(" AND ")} ORDER BY e.due_date, e.id LIMIT ?`,
    [...params, f.limite ?? 300],
  );

  const d0 = today();
  const comSituacao = rows.map((e) => {
    const liquidado = f.direction === "receber" ? e.recebido_cents : e.pago_cents;
    return {
      ...e,
      liquidado_cents: liquidado,
      saldo_cents: Math.max(0, e.amount_cents - liquidado),
      situacao: situacaoParcela(e, liquidado, d0),
    };
  });

  if (!f.situacao || f.situacao === "todas") return comSituacao;
  if (f.situacao === "abertas") return comSituacao.filter((e) => e.situacao === "aberta" || e.situacao === "parcial");
  if (f.situacao === "vencidas") return comSituacao.filter((e) => e.situacao === "vencida");
  return comSituacao.filter((e) => e.situacao === "quitada");
}

/** Totais de previsto, liquidado e em atraso, para os cartoes do painel. */
export async function totaisEntries(direction: "receber" | "pagar", companyId?: number) {
  const cid = await empresa(companyId);
  const campo = direction === "receber" ? "payments" : "expenses";
  const linha = await one<any>(
    `SELECT
       COALESCE(SUM(e.amount_cents),0) AS previsto,
       COALESCE(SUM((SELECT SUM(m.amount_cents) FROM ${campo} m WHERE m.entry_id = e.id)),0) AS liquidado,
       COALESCE(SUM(CASE WHEN e.due_date < ? THEN e.amount_cents END),0) AS vencendo
     FROM financial_entries e
     LEFT JOIN reservations r ON r.id = e.reservation_id
     WHERE e.company_id = ? AND e.direction = ? AND e.status <> 'cancelada'
       AND (e.direction <> 'receber' OR COALESCE(r.status, '') <> 'cancelada')`,
    [today(), cid, direction],
  );

  // atrasado e o que ja venceu e ainda nao foi liquidado
  const vencidas = await all<any>(
    `SELECT e.amount_cents,
            COALESCE((SELECT SUM(m.amount_cents) FROM ${campo} m WHERE m.entry_id = e.id),0) AS liquidado
       FROM financial_entries e
       LEFT JOIN reservations r ON r.id = e.reservation_id
      WHERE e.company_id = ? AND e.direction = ? AND e.status <> 'cancelada' AND e.due_date < ?
        AND (e.direction <> 'receber' OR COALESCE(r.status, '') <> 'cancelada')`,
    [cid, direction, today()],
  );
  const atrasado = vencidas.reduce((s, e) => s + Math.max(0, e.amount_cents - e.liquidado), 0);

  const previsto = Number(linha?.previsto ?? 0);
  const liquidado = Number(linha?.liquidado ?? 0);
  return { previsto, liquidado, saldo: Math.max(0, previsto - liquidado), atrasado };
}

/* ------------------------------------------------------------------ */
/* Adiantamento                                                        */
/* ------------------------------------------------------------------ */

/**
 * Adiantamento de uma reserva.
 *
 * Nao e um livro novo: cenario A (pago agora) grava direto em `payments`,
 * igual a qualquer pagamento de reserva; cenario B (agendado) cria uma linha
 * em `financial_entries` marcada com category='Adiantamento', igual a
 * qualquer parcela a receber. A diferenca do parcelamento comum e que aqui o
 * valor e livre (nao precisa somar o total da reserva) e so existe um
 * adiantamento em aberto por vez, para a tela ter um lugar so para mostrar.
 */

/** Quanto ainda pode ser prometido: total menos recebido menos ja agendado. */
export async function saldoDisponivelAdiantamento(reservationId: number, companyId?: number): Promise<number> {
  const cid = await empresa(companyId);
  const r = await one<any>(`SELECT total_cents FROM reservations WHERE id = ? AND company_id = ?`, [reservationId, cid]);
  if (!r) return 0;
  const recebido = await scalar<number>(`SELECT COALESCE(SUM(amount_cents),0) FROM payments WHERE reservation_id = ?`, [
    reservationId,
  ]);
  const agendado = await scalar<number>(
    `SELECT COALESCE(SUM(amount_cents),0) FROM financial_entries
      WHERE reservation_id = ? AND category = 'Adiantamento' AND status = 'aberta'`,
    [reservationId],
  );
  return Math.max(0, r.total_cents - recebido - agendado);
}

/** O adiantamento em aberto da reserva, se existir. So um por vez. */
export async function adiantamentoAberto(reservationId: number) {
  return await one<any>(
    `SELECT * FROM financial_entries WHERE reservation_id = ? AND category = 'Adiantamento' AND status = 'aberta'
      ORDER BY id DESC LIMIT 1`,
    [reservationId],
  );
}

/** Historico completo de adiantamentos da reserva, do mais recente ao mais antigo. */
export async function adiantamentosDaReserva(reservationId: number, companyId?: number) {
  const cid = await empresa(companyId);
  return await all<any>(
    `${ENTRY_SELECT} WHERE e.company_id = ? AND e.reservation_id = ? AND e.category = 'Adiantamento' ORDER BY e.id DESC`,
    [cid, reservationId],
  );
}

/**
 * Percentual de adiantamento previsto da EMPRESA (Configuracoes > Empresa).
 *
 * Devolve 0 quando a chave nao existe, esta vazia ou e invalida — na pratica,
 * "sem adiantamento previsto". Uma reserva que tenha adiantamento proprio
 * registrado nunca consulta isto (ver adiantamentoPrevisto).
 */
export async function percentualAdiantamento(companyId?: number): Promise<number> {
  const cid = await empresa(companyId);
  const s = await settingsDaEmpresa(cid);
  return pctDigitado(s.advance_percent) ?? 0;
}

/**
 * Adiantamento EFETIVAMENTE RECEBIDO da reserva, em centavos (liquido).
 *
 * Le SO o livro do caixa (`payments`), nunca as previsoes: adiantamento
 * agendado e ainda em aberto e promessa, nao dinheiro. E o adiantamento e
 * identificado pelas mesmas marcas que o fluxo grava:
 *
 *   1. recebido no ato (cenario A de criarAdiantamento): pagamento com
 *      notes='Adiantamento' e sem entry_id;
 *   2. agendado e depois CONFIRMADO (confirmarAdiantamento): pagamento ligado
 *      por entry_id a um lancamento category='Adiantamento'.
 *
 * Pagamento comum de reserva nao entra, mesmo que quite a reserva.
 *
 * Estorno: a devolucao e uma linha NEGATIVA ligada ao recebimento original por
 * `refund_of_payment_id` (ver ./estornos). Ela entra com o sinal negativo e o
 * original continua no historico, entao a soma da exatamente o liquido — o
 * adiantamento estornado deixa de contar, sem apagar nada e sem contar duas
 * vezes o mesmo lancamento (cada linha e somada uma unica vez).
 *
 * Exclusao ja e um DELETE em payments: registro apagado nao aparece na soma.
 * Tambem ficam de fora linhas de transferencia entre contas (transfer_group),
 * que nao sao recebimento de reserva.
 */
export async function adiantamentosRecebidos(reservationId: number, companyId?: number): Promise<number> {
  const cid = await empresa(companyId);
  const total = await scalar<number>(
    `SELECT COALESCE(SUM(p.amount_cents),0)
       FROM payments p
       LEFT JOIN financial_entries e ON e.id = p.entry_id
       LEFT JOIN payments origem ON origem.id = p.refund_of_payment_id
       LEFT JOIN financial_entries oe ON oe.id = origem.entry_id
      WHERE p.reservation_id = ? AND p.company_id = ? AND p.transfer_group IS NULL
        AND (
          (p.refund_of_payment_id IS NULL AND p.amount_cents > 0
             AND (p.notes = 'Adiantamento' OR e.category = 'Adiantamento'))
          OR
          (p.refund_of_payment_id IS NOT NULL
             AND (origem.notes = 'Adiantamento' OR oe.category = 'Adiantamento'))
        )`,
    [reservationId, cid],
  );
  return Number(total ?? 0);
}

export type PercentuaisContrato = { adiantamento: number; saldo: number };

/**
 * Percentuais do contrato: adiantamento e saldo restante.
 *
 * Pura de proposito — a regra mora aqui e a tela/documento so formata.
 *
 *   * com adiantamento RECEBIDO e total valido: percentual real =
 *     (recebido / total) * 100, e ele prevalece sobre o padrao da empresa;
 *   * sem adiantamento recebido (ou sem base de calculo, porque o total e zero
 *     ou invalido): vale o percentual padrao de Configuracoes > Empresa.
 *
 * Os dois percentuais sao limitados a 0–100 (adiantamento maior que o total nao
 * produz percentual negativo nem saldo negativo) e arredondados a duas casas; o
 * saldo e 100 menos o adiantamento JA arredondado, entao os dois sempre somam
 * exatamente 100. Nada aqui le ou grava reserva, adiantamento ou configuracao:
 * e so o retrato financeiro do momento da geracao.
 */
export function percentuaisContrato(
  totalCents: number,
  recebidoCents: number,
  percentualPadrao: number,
): PercentuaisContrato {
  const total = Number.isFinite(totalCents) ? totalCents : 0;
  const recebido = Number.isFinite(recebidoCents) ? recebidoCents : 0;
  const padrao = Number.isFinite(percentualPadrao) ? percentualPadrao : 0;
  const base = total > 0 && recebido > 0 ? (recebido / total) * 100 : padrao;
  const adiantamento = Math.round(Math.min(100, Math.max(0, base)) * 100) / 100;
  return { adiantamento, saldo: Math.round((100 - adiantamento) * 100) / 100 };
}

/**
 * Adiantamento PREVISTO da reserva: a condicao comercial combinada com o
 * cliente, escrita no livro do PREVISTO — independente de o dinheiro ja ter
 * entrado. E a fonte de {{adiantamento_valor}} no contrato.
 *
 * Tres origens, nesta ordem (a primeira que existir vence):
 *
 * 1. O lancamento de adiantamento da reserva (financial_entries,
 *    category='Adiantamento'), sempre o MAIS RECENTE que nao foi cancelado.
 *    E a mesma linha que a tela mostra e que `atualizarAdiantamentoAgendado`
 *    edita: se as condicoes mudarem depois da criacao, vale a condicao
 *    vigente. Estar 'aberta' (ainda nao paga) ou 'quitada' (ja paga) nao muda
 *    o valor combinado — contrato fala de condicao comercial, o caixa e o
 *    livro de `payments`.
 *
 * 2. Na ausencia de lancamento, o adiantamento RECEBIDO NO ATO: o cenario A
 *    de `criarAdiantamento` nao cria linha em financial_entries, grava so o
 *    pagamento, marcado com notes='Adiantamento' pelo proprio sistema. Esse
 *    pagamento e o registro da condicao, nao um pagamento qualquer — por isso
 *    entra; os demais pagamentos da reserva nunca entram aqui.
 *
 * 3. Se a reserva nao tem adiantamento proprio, vale o PERCENTUAL PADRAO da
 *    empresa (advance_percent, Configuracoes > Empresa): a condicao comercial
 *    que a propria clausula do contrato declara (ex.: 30% do total). Percentual
 *    vazio ou 0 devolve zero.
 *
 * Pagamento comum nao vira adiantamento: reservas quitadas por fora continuam
 * com o valor combinado (ou o percentual padrao) e saldo contratual intacto.
 * Escopado pela empresa, como todo o resto do livro.
 */
export async function adiantamentoPrevisto(reservationId: number, companyId?: number): Promise<number> {
  const cid = await empresa(companyId);
  const entry = await one<any>(
    `SELECT amount_cents FROM financial_entries
      WHERE reservation_id = ? AND company_id = ? AND category = 'Adiantamento' AND status <> 'cancelada'
      ORDER BY id DESC LIMIT 1`,
    [reservationId, cid],
  );
  if (entry) return entry.amount_cents || 0;
  const recebidoNoAto = await scalar<number>(
    `SELECT COALESCE(SUM(amount_cents),0) FROM payments
      WHERE reservation_id = ? AND company_id = ? AND notes = 'Adiantamento'`,
    [reservationId, cid],
  );
  if (recebidoNoAto) return recebidoNoAto;
  const total = await scalar<number>(`SELECT COALESCE(total_cents,0) FROM reservations WHERE id = ? AND company_id = ?`, [
    reservationId,
    cid,
  ]);
  if (!total) return 0;
  return descontoDePct(total, await percentualAdiantamento(cid));
}

/**
 * Saldo CONTRATUAL previsto: o que resta do total da reserva depois do
 * adiantamento previsto ({{valor_saldo}} do contrato e o "restante previsto"
 * do documento impresso da reserva).
 *
 * Pura de proposito — a regra de negocio mora aqui, nao em cada tela, para o
 * valor nunca divergir entre o contrato e o impresso.
 */
export function saldoContratualPrevisto(totalCents: number, adiantamentoCents: number): number {
  return Math.max(0, (totalCents ?? 0) - adiantamentoCents);
}

type EntradaAdiantamento = {
  reservationId: number;
  amountCents: number;
  imediato: boolean;
  dataPrevista: string;
  method: string;
  accountId?: number | null;
  notes?: string;
  userId: number;
};

/**
 * Registra o adiantamento, nos dois cenarios.
 *
 * Cenario A: entra direto em payments, contado na hora. Cenario B: vira uma
 * previsao em financial_entries, e o dinheiro so aparece quando alguem
 * confirmar o recebimento — exatamente a mesma regra que ja vale para
 * qualquer parcela a receber deste sistema.
 */
export async function criarAdiantamento(opts: EntradaAdiantamento): Promise<string | null> {
  const reserva = await one<any>(
    `SELECT r.id, r.number, r.customer_id, r.company_id, c.name AS customer_name FROM reservations r
       JOIN customers c ON c.id = r.customer_id WHERE r.id = ?`,
    [opts.reservationId],
  );
  if (!reserva) return "Reserva não encontrada.";
  // O dinheiro segue a reserva: payments/entries herdam o company_id dela.
  const companyId = reserva.company_id;

  const saldo = await saldoDisponivelAdiantamento(opts.reservationId);
  const erroValor = validarValorAdiantamento(opts.amountCents, saldo);
  if (erroValor) return erroValor;

  if (opts.imediato) {
    // a conta acompanha o dinheiro: o adiantamento recebido aqui ja e caixa,
    // entao o account_id tem que sobreviver ate o payments, igual acontece na
    // confirmacao de um adiantamento agendado (confirmarAdiantamento)
    await insert(
      `INSERT INTO payments (reservation_id, amount_cents, method, paid_at, notes, account_id, created_by, company_id)
       VALUES (?,?,?,?,?,?,?,?)`,
      [
        opts.reservationId,
        opts.amountCents,
        opts.method,
        opts.dataPrevista || today(),
        "Adiantamento",
        opts.accountId ?? null,
        opts.userId,
        companyId,
      ],
    );
    return null;
  }

  const erroData = validarDataPrevista(opts.dataPrevista);
  if (erroData) return erroData;

  // so um adiantamento agendado por vez: a tela mostra um lugar so, e permitir
  // dois ao mesmo tempo so criaria confusao sobre qual confirmar
  const existente = await adiantamentoAberto(opts.reservationId);
  if (existente) {
    return "Já existe um adiantamento agendado para esta reserva. Confirme ou cancele o atual antes de criar outro.";
  }

  const numero = await nextNumber("financial_entries", "REC");
  await insert(
    `INSERT INTO financial_entries
      (number, direction, origin, customer_id, reservation_id, category, description,
       amount_cents, due_date, installment, installments_total, account_id, expected_method, notes, created_by, company_id)
     VALUES (?,'receber','locacao',?,?,'Adiantamento',?,?,?,1,1,?,?,?,?,?)`,
    [
      numero,
      reserva.customer_id,
      opts.reservationId,
      `Adiantamento ${reserva.number} - ${reserva.customer_name}`,
      opts.amountCents,
      opts.dataPrevista,
      opts.accountId ?? null,
      opts.method,
      opts.notes ?? null,
      opts.userId,
      companyId,
    ],
  );
  return null;
}

/** Altera valor, data ou forma prevista de um adiantamento ainda em aberto. */
export async function atualizarAdiantamentoAgendado(
  entryId: number,
  opts: { amountCents: number; dataPrevista: string; method: string; userId: number },
): Promise<string | null> {
  const entry = await one<any>(
    `SELECT * FROM financial_entries WHERE id = ? AND category = 'Adiantamento'`,
    [entryId],
  );
  if (!entry) return "Adiantamento não encontrado.";
  if (entry.status !== "aberta") return "Este adiantamento já foi recebido ou cancelado e não pode ser alterado.";

  // o saldo disponivel ignora este proprio adiantamento, senao ele contaria
  // duas vezes contra si mesmo na hora de validar o novo valor
  const saldo = (await saldoDisponivelAdiantamento(entry.reservation_id)) + entry.amount_cents;
  const erroValor = validarValorAdiantamento(opts.amountCents, saldo);
  if (erroValor) return erroValor;
  const erroData = validarDataPrevista(opts.dataPrevista);
  if (erroData) return erroData;

  const r = await run(
    `UPDATE financial_entries SET amount_cents=?, due_date=?, expected_method=?, updated_at=datetime('now','localtime')
      WHERE id=? AND status='aberta'`,
    [opts.amountCents, opts.dataPrevista, opts.method, entryId],
  );
  if (!r.meta.changes) return "Este adiantamento já foi recebido ou cancelado e não pode ser alterado.";
  return null;
}

/** Cancela um agendamento que ainda nao foi recebido. Preserva o registro. */
export async function cancelarAdiantamentoAgendado(entryId: number): Promise<boolean> {
  const r = await run(
    `UPDATE financial_entries SET status='cancelada', updated_at=datetime('now','localtime')
      WHERE id=? AND category='Adiantamento' AND status='aberta'`,
    [entryId],
  );
  return !!r.meta.changes;
}

/**
 * Confirma o recebimento de um adiantamento agendado.
 *
 * A trava e o UPDATE em si: ele so muda alguma linha se o lancamento ainda
 * estiver aberto no instante exato em que roda, e o D1 executa cada
 * declaracao de forma atomica mesmo fora de uma transacao explicita. Duas
 * confirmacoes simultaneas viram duas UPDATEs concorrentes; so uma acha a
 * linha em 'aberta' e muda alguma coisa, a outra ve mudanca zero e para ali,
 * antes de cogitar inserir um pagamento. O mesmo padrao usado em
 * usarRecompensa (fidelidade) e em assinar (contrato).
 */
export async function confirmarAdiantamento(
  entryId: number,
  opts: { method?: string; paidAt: string; accountId?: number | null; userId: number },
): Promise<string | null> {
  const entry = await one<any>(
    `SELECT * FROM financial_entries WHERE id = ? AND category = 'Adiantamento'`,
    [entryId],
  );
  if (!entry) return "Adiantamento não encontrado.";
  if (entry.status === "cancelada") return "Este adiantamento foi cancelado e não pode ser confirmado.";

  const marcou = await run(
    `UPDATE financial_entries SET status='quitada', updated_at=datetime('now','localtime') WHERE id=? AND status='aberta'`,
    [entryId],
  );
  if (!marcou.meta.changes) return "Este adiantamento já foi confirmado.";

  const metodo = opts.method || entry.expected_method || "pix";
  await insert(
    `INSERT INTO payments (reservation_id, amount_cents, method, paid_at, notes, entry_id, account_id, created_by, company_id)
     VALUES (?,?,?,?,?,?,?,?,?)`,
    [
      entry.reservation_id,
      entry.amount_cents,
      metodo,
      opts.paidAt || today(),
      entry.description,
      entryId,
      opts.accountId ?? entry.account_id,
      opts.userId,
      // empresa do pagamento = empresa do lançamento (linha pai)
      entry.company_id,
    ],
  );
  return null;
}

/** Adiantamentos agendados que vencem hoje ou ja venceram, para o painel e a rotina diaria. */
export async function adiantamentosPendentes(hoje = today(), companyId?: number) {
  const cid = await empresa(companyId);
  return await all<any>(
    `SELECT e.*, c.name AS customer_name, r.number AS reservation_number
       FROM financial_entries e
       JOIN customers c ON c.id = e.customer_id
       LEFT JOIN reservations r ON r.id = e.reservation_id
      WHERE e.company_id = ? AND e.category = 'Adiantamento' AND e.status = 'aberta' AND e.due_date <= ?
        AND (r.id IS NULL OR r.status <> 'cancelada')
      ORDER BY e.due_date, e.id`,
    [cid, hoje],
  );
}
