import "server-only";
import { all, insert, one, run, scalar } from "./db";
import { stamp } from "./stock";
import type { ContractSituation } from "./domain";

/**
 * Escopo de empresa das leituras de reserva.
 *
 * As telas passam o company_id do contexto autenticado; quem nao passa
 * (cron, testes, rotinas internas) resolve pela sessao/empresa padrao.
 */
async function empresa(companyId?: number): Promise<number> {
  if (companyId !== undefined) return companyId;
  const { tenantCompanyId } = await import("./tenant");
  return await tenantCompanyId();
}

/* ------------------------------------------------------------------ */
/* Totais                                                              */
/* ------------------------------------------------------------------ */

/** Recalcula subtotais dos itens e o total da reserva. Fonte unica da verdade.
 *  period_qty = períodos cobrados (migração 0044): linha 'fixo' tem 1 e a
 *  fórmula é exatamente a antiga qty × unit − discount; linha 'diária' tem os
 *  dias de calendário da janela gravados no item. */
export async function recalcReservation(id: number) {
  await run(
    `UPDATE reservation_items
        SET subtotal_cents = MAX(0, qty * period_qty * unit_price_cents - discount_cents)
      WHERE reservation_id = ?`,
    [id],
  );
  const items = await scalar<number>(
    `SELECT COALESCE(SUM(subtotal_cents),0) FROM reservation_items WHERE reservation_id = ?`,
    [id],
  );
  // extension_cents = hora extra da extensão de retirada (migração 0045).
  // Default 0 em toda linha antiga: total idêntico ao de antes.
  await run(
    `UPDATE reservations
        SET items_cents = ?,
            total_cents = MAX(0, ? + freight_cents + assembly_cents + disassembly_cents + other_cents + extension_cents - discount_cents),
            updated_at  = datetime('now','localtime')
      WHERE id = ?`,
    [items, items, id],
  );
}

export async function recalcQuote(id: number) {
  await run(
    `UPDATE quote_items SET subtotal_cents = MAX(0, qty * period_qty * unit_price_cents - discount_cents) WHERE quote_id = ?`,
    [id],
  );
  const items = await scalar<number>(`SELECT COALESCE(SUM(subtotal_cents),0) FROM quote_items WHERE quote_id = ?`, [id]);
  await run(
    `UPDATE quotes
        SET items_cents = ?,
            total_cents = MAX(0, ? + freight_cents + assembly_cents + disassembly_cents + other_cents + extension_cents - discount_cents),
            updated_at  = datetime('now','localtime')
      WHERE id = ?`,
    [items, items, id],
  );
}

/* ------------------------------------------------------------------ */
/* Operacoes vinculadas (entrega / retirada / montagem / desmontagem)  */
/* ------------------------------------------------------------------ */

const KIND_FLAG: Record<string, string> = {
  entrega: "needs_delivery",
  retirada: "needs_pickup",
  montagem: "needs_assembly",
  desmontagem: "needs_disassembly",
};

/**
 * Mantem a agenda operacional em sincronia com a reserva.
 * Cria o que falta, reagenda o que mudou e cancela o que foi desmarcado.
 * Nunca sobrescreve operacao ja concluida.
 */
export async function syncOperations(reservationId: number) {
  const r = await one<any>(`SELECT * FROM reservations WHERE id = ?`, [reservationId]);
  if (!r) return;
  // A RESERVA é a fonte do tenant: operações nascem com o company_id dela.
  const companyId = r.company_id;

  const when: Record<string, string> = {
    entrega: stamp(r.delivery_at || r.event_date, "08:00"),
    montagem: stamp(r.delivery_at || r.event_date, "08:00"),
    retirada: stamp(r.pickup_at || r.event_date, "18:00"),
    desmontagem: stamp(r.pickup_at || r.event_date, "18:00"),
  };

  for (const kind of Object.keys(KIND_FLAG)) {
    const wanted = r.status !== "cancelada" && !!r[KIND_FLAG[kind]];
    const existing = await one<any>(`SELECT * FROM operations WHERE reservation_id = ? AND kind = ?`, [
      reservationId,
      kind,
    ]);

    if (wanted && !existing) {
      await insert(`INSERT INTO operations (kind, reservation_id, scheduled_at, status, company_id) VALUES (?,?,?, 'pendente', ?)`, [
        kind,
        reservationId,
        when[kind],
        companyId,
      ]);
    } else if (wanted && existing) {
      if (existing.status === "concluida") continue;
      const updates: string[] = [];
      const params: any[] = [];
      if (existing.scheduled_at !== when[kind]) {
        updates.push("scheduled_at = ?");
        params.push(when[kind]);
      }
      if (existing.status === "cancelada") {
        updates.push("status = 'pendente'");
      }
      if (updates.length) {
        params.push(reservationId, kind);
        await run(
          `UPDATE operations SET ${updates.join(", ")}, updated_at = datetime('now','localtime')
            WHERE reservation_id = ? AND kind = ?`,
          params,
        );
      }
    } else if (!wanted && existing && existing.status !== "concluida" && existing.status !== "cancelada") {
      await run(
        `UPDATE operations SET status = 'cancelada', updated_at = datetime('now','localtime')
          WHERE id = ?`,
        [existing.id],
      );
    }
  }
}

/* ------------------------------------------------------------------ */
/* Financeiro da reserva                                               */
/* ------------------------------------------------------------------ */

export type ReservationMoney = {
  total: number;
  paid: number;
  balance: number;
  deposit: number;
  depositStatus: string;
  depositRetained: number;
  /** Adiantamento agendado, ainda nao recebido. Nao entra em `paid` nem reduz `balance`. */
  scheduledAdvance: number;
  /** Devolvido ao cliente por estorno. Ja descontado de `paid` (que e liquido). */
  refunded: number;
};

export async function reservationMoney(id: number, companyId?: number): Promise<ReservationMoney> {
  const cid = await empresa(companyId);
  /*
   * As quatro leituras são independentes e viram UMA onda (dentro do lote da
   * tela, um único batch). Encadeadas como antes, cada uma era uma volta ao
   * D1 — o caminho mais fundo da tela de detalhe.
   */
  const [total, paid, dep, scheduledAdvance, refunded] = await Promise.all([
    scalar<number>(`SELECT COALESCE(total_cents,0) FROM reservations WHERE id = ? AND company_id = ?`, [id, cid]),
    scalar<number>(`SELECT COALESCE(SUM(amount_cents),0) FROM payments WHERE reservation_id = ? AND company_id = ?`, [id, cid]),
    one<any>(`SELECT * FROM deposits WHERE reservation_id = ? AND company_id = ? ORDER BY id DESC LIMIT 1`, [id, cid]),
    // adiantamento combinado para o futuro: e promessa, nao caixa, entao fica
    // separado do que a reserva ja recebeu de verdade
    scalar<number>(
      `SELECT COALESCE(SUM(amount_cents),0) FROM financial_entries
        WHERE reservation_id = ? AND company_id = ? AND category = 'Adiantamento' AND status = 'aberta'`,
      [id, cid],
    ),
    // devolucoes ao cliente (estornos): linhas negativas do caixa da RESERVA.
    // Transferencia entre contas tem reservation_id nulo e nao e devolucao.
    scalar<number>(
      `SELECT COALESCE(SUM(-amount_cents),0) FROM payments
        WHERE reservation_id = ? AND company_id = ? AND amount_cents < 0 AND transfer_group IS NULL`,
      [id, cid],
    ),
  ]);
  return {
    total,
    paid,
    balance: total - paid,
    deposit: dep?.amount_cents ?? 0,
    depositStatus: dep?.status ?? "nao_recebida",
    depositRetained: dep?.retained_cents ?? 0,
    scheduledAdvance,
    refunded,
  };
}

/* ------------------------------------------------------------------ */
/* Leitura                                                             */
/* ------------------------------------------------------------------ */

export const RESERVATION_SELECT = `
  SELECT r.*, c.name AS customer_name, c.phone AS customer_phone, c.whatsapp AS customer_whatsapp,
         c.doc AS customer_doc, c.email AS customer_email,
         c.district AS customer_district, c.city AS customer_city,
         (SELECT COALESCE(SUM(amount_cents),0) FROM payments p WHERE p.reservation_id = r.id) AS paid_cents,
         (SELECT COUNT(*) FROM reservation_items i WHERE i.reservation_id = r.id) AS item_count,
         (SELECT COALESCE(SUM(qty),0) FROM reservation_items i WHERE i.reservation_id = r.id) AS item_qty,
         (SELECT d.status FROM deposits d WHERE d.reservation_id = r.id ORDER BY d.id DESC LIMIT 1) AS deposit_status,
         (SELECT d.amount_cents FROM deposits d WHERE d.reservation_id = r.id ORDER BY d.id DESC LIMIT 1) AS deposit_cents,
         (SELECT ct.status FROM contracts ct WHERE ct.reservation_id = r.id AND ct.status <> 'cancelado' ORDER BY ct.id DESC LIMIT 1) AS contract_status
    FROM reservations r
    JOIN customers c ON c.id = r.customer_id`;

/* ------------------------------------------------------------------ */
/* Situacao do contrato nos cards da reserva                          */
/* ------------------------------------------------------------------ */

/**
 * Contrato vigente da reserva: o mais recente nao cancelado e nao substituido.
 * E a mesma regra de ensureContract/substituirContrato: contrato revogado ou
 * substituido nunca representa a versao atual da reserva.
 */
const contratoVigenteSql = (alias: string) => `EXISTS (
  SELECT 1 FROM contracts vig
   WHERE vig.reservation_id = ${alias}.id
     AND vig.company_id = ${alias}.company_id
     AND vig.status <> 'cancelado'
     AND vig.superseded_by_id IS NULL
)`;

/**
 * Contrato vigente com assinatura registrada no sistema.
 *
 * Assinado = contrato marcado como 'assinado' (signed_at preenchido no fluxo
 * manual ou na assinatura digital) OU registro efetivo em contract_signatures
 * com status 'assinado' e signed_at. Gerar, enviar, visualizar ou baixar o
 * contrato nao cria nenhum desses registros.
 */
const contratoVigenteAssinadoSql = (alias: string) => `EXISTS (
  SELECT 1 FROM contracts vig
   WHERE vig.id = (
           SELECT MAX(v2.id) FROM contracts v2
            WHERE v2.reservation_id = ${alias}.id
              AND v2.company_id = ${alias}.company_id
              AND v2.status <> 'cancelado'
              AND v2.superseded_by_id IS NULL
         )
     AND (vig.status = 'assinado'
          OR vig.signed_at IS NOT NULL
          OR EXISTS (SELECT 1 FROM contract_signatures sig
                      WHERE sig.contract_id = vig.id
                        AND sig.status = 'assinado'
                        AND sig.signed_at IS NOT NULL))
)`;

/**
 * Clausula WHERE do filtro por situacao do contrato (alias padrao: r).
 * Devolve null para situacao vazia/invalida (sem filtro).
 */
export function contractSituationWhere(situacao: string, alias = "r"): string | null {
  if (situacao === "nao_gerado") return `NOT ${contratoVigenteSql(alias)}`;
  if (situacao === "assinado") return contratoVigenteAssinadoSql(alias);
  if (situacao === "aguardando") {
    return `(${contratoVigenteSql(alias)} AND NOT ${contratoVigenteAssinadoSql(alias)})`;
  }
  return null;
}

/**
 * Situacao do contrato de varias reservas em UMA consulta (nunca uma por
 * cartao). Reserva sem contrato vigente fica 'nao_gerado'; reserva com
 * contrato vigente assinado fica 'assinado'; as demais ficam 'aguardando'.
 */
export async function contractSituationsForReservations(
  ids: number[],
  companyId?: number,
): Promise<Map<number, ContractSituation>> {
  const situacaoPorReserva = new Map<number, ContractSituation>();
  if (ids.length === 0) return situacaoPorReserva;
  const marcas = ids.map(() => "?").join(",");
  const cid = await empresa(companyId);
  const rows = await all<any>(
    `SELECT ct.reservation_id, ct.status, ct.signed_at,
            EXISTS (SELECT 1 FROM contract_signatures sig
                     WHERE sig.contract_id = ct.id
                       AND sig.status = 'assinado'
                       AND sig.signed_at IS NOT NULL) AS assinado_digital
       FROM contracts ct
       JOIN reservations r ON r.id = ct.reservation_id AND r.company_id = ct.company_id
      WHERE ct.company_id = ?
        AND ct.reservation_id IN (${marcas})
        AND ct.status <> 'cancelado'
        AND ct.superseded_by_id IS NULL
        AND ct.id = (
              SELECT MAX(v2.id) FROM contracts v2
               WHERE v2.reservation_id = ct.reservation_id
                 AND v2.company_id = ct.company_id
                 AND v2.status <> 'cancelado'
                 AND v2.superseded_by_id IS NULL
            )`,
    [cid, ...ids],
  );
  const comContrato = new Set<number>();
  for (const row of rows) {
    comContrato.add(row.reservation_id);
    const assinado = row.status === "assinado" || !!row.signed_at || !!row.assinado_digital;
    situacaoPorReserva.set(row.reservation_id, assinado ? "assinado" : "aguardando");
  }
  for (const id of ids) {
    if (!comContrato.has(id)) situacaoPorReserva.set(id, "nao_gerado");
  }
  return situacaoPorReserva;
}

/** Reserva por id, SEMPRE escopada pela empresa (companyId ausente = sessão/cron). */
export async function getReservation(id: number, companyId?: number) {
  let cid = companyId;
  if (cid === undefined) {
    const { tenantCompanyId } = await import("./tenant");
    cid = await tenantCompanyId();
  }
  return await one<any>(`${RESERVATION_SELECT} WHERE r.id = ? AND r.company_id = ?`, [id, cid]);
}

export async function getReservationByNumber(number: string) {
  return await one<any>(`${RESERVATION_SELECT} WHERE r.number = ?`, [number]);
}

export async function reservationItems(id: number, companyId?: number) {
  const cid = await empresa(companyId);
  return await all<any>(
    `SELECT i.*, p.name AS product_name, p.code AS product_code, p.kind AS product_kind
       FROM reservation_items i JOIN products p ON p.id = i.product_id
      WHERE i.reservation_id = ? AND i.company_id = ? ORDER BY i.id`,
    [id, cid],
  );
}

export async function quoteItems(id: number) {
  return await all<any>(
    `SELECT i.*, p.name AS product_name, p.code AS product_code, p.kind AS product_kind
       FROM quote_items i JOIN products p ON p.id = i.product_id
      WHERE i.quote_id = ? ORDER BY i.id`,
    [id],
  );
}

export async function reservationOperations(id: number, companyId?: number) {
  const cid = await empresa(companyId);
  return await all<any>(
    `SELECT o.*, v.name AS vehicle_name FROM operations o
       LEFT JOIN vehicles v ON v.id = o.vehicle_id
      WHERE o.reservation_id = ? AND o.company_id = ? ORDER BY o.scheduled_at`,
    [id, cid],
  );
}

/**
 * Resumo "3x Kit Mesa, 2x Cadeira" a partir dos itens JA carregados.
 *
 * Antes reconsultava o banco com os itens que a tela de detalhe ja tinha em
 * maos — uma consulta desperdicada por abertura. Quem tem a lista em memoria
 * passa direto; quem so tem o id usa reservationItems antes.
 */
export function itemsSummary(items: { qty: number; product_name: string }[]): string {
  return items.map((i) => `${i.qty}x ${i.product_name}`).join(", ");
}

/* ------------------------------------------------------------------ */
/* Itens comerciais para as listagens                                  */
/* ------------------------------------------------------------------ */

export type ComponenteResumo = { product_id: number; name: string; qty: number };
export type ItemResumo = {
  item_id: number;
  product_id: number;
  name: string;
  qty: number;
  kind: string;
  /** So para kit: o que sai do galpao. Vem do que foi gravado na reserva. */
  componentes: ComponenteResumo[];
};

/**
 * Itens de varias reservas de uma vez.
 *
 * A listagem mostra o produto comercial que o cliente contratou ("5x Kit Mesa
 * + 4 Cadeiras"), nao a soma de pecas. A composicao vem de
 * reservation_item_components, que e o retrato do kit no dia da reserva: se a
 * receita do kit mudar depois, a reserva antiga continua exibindo o que foi
 * realmente separado. Duas consultas para a pagina inteira, nunca uma por
 * reserva.
 */
export async function itemsForReservations(ids: number[], companyId?: number): Promise<Map<number, ItemResumo[]>> {
  const porReserva = new Map<number, ItemResumo[]>();
  if (ids.length === 0) return porReserva;
  const marcas = ids.map(() => "?").join(",");
  const cid = await empresa(companyId);

  const [itens, componentes] = await Promise.all([
    all<any>(
      `SELECT i.id AS item_id, i.reservation_id, i.product_id, i.qty,
              p.name AS product_name, p.kind AS product_kind
         FROM reservation_items i JOIN products p ON p.id = i.product_id
        WHERE i.reservation_id IN (${marcas}) AND i.company_id = ?
        ORDER BY i.reservation_id, i.id`,
      [...ids, cid],
    ),
    all<any>(
      `SELECT c.reservation_item_id, c.product_id, c.qty, p.name AS product_name
         FROM reservation_item_components c JOIN products p ON p.id = c.product_id
        WHERE c.reservation_id IN (${marcas}) AND c.company_id = ?
        ORDER BY c.id`,
      [...ids, cid],
    ),
  ]);

  const porItem = new Map<number, ComponenteResumo[]>();
  for (const c of componentes) {
    const lista = porItem.get(c.reservation_item_id) ?? [];
    lista.push({ product_id: c.product_id, name: c.product_name, qty: c.qty });
    porItem.set(c.reservation_item_id, lista);
  }

  for (const i of itens) {
    const brutos = porItem.get(i.item_id) ?? [];
    // produto simples tem uma linha 1:1 apontando para ele mesmo; isso nao e
    // composicao, e repetir "2x Mesa - composicao: 2x Mesa" so poluiria a tela
    const componentesReais =
      brutos.length === 1 && brutos[0].product_id === i.product_id ? [] : brutos;
    const lista = porReserva.get(i.reservation_id) ?? [];
    lista.push({
      item_id: i.item_id,
      product_id: i.product_id,
      name: i.product_name,
      qty: i.qty,
      kind: i.product_kind,
      componentes: componentesReais,
    });
    porReserva.set(i.reservation_id, lista);
  }
  return porReserva;
}

/**
 * Composicao CONTRATADA de cada item da reserva, por reservation_item_id.
 *
 * Le reservation_item_components — o retrato da composicao gravado no momento
 * em que a reserva foi salva (writeRental apaga e regrava a cada edicao). Por
 * isso alterar o cadastro de um kit depois NAO muda reservas antigas.
 *
 * Produto simples grava uma linha 1:1 apontando para ele mesmo (backfill da
 * migration 0002 e writeRental): isso nao e composicao e e descartado aqui,
 * do mesmo jeito que em itemsForReservations.
 *
 * Reserva sem composicao gravada devolve mapa vazio: nenhum fallback para o
 * cadastro atual, justamente para nao reescrever o passado.
 */
export async function componentesDosItens(
  reservationId: number,
  companyId?: number,
): Promise<Map<number, { product_id: number; name: string; qty_per_unit: number }[]>> {
  const cid = await empresa(companyId);
  const rows = await all<any>(
    `SELECT c.reservation_item_id, c.product_id, c.qty, c.qty_per_unit, p.name AS product_name,
            i.product_id AS item_product_id
       FROM reservation_item_components c
       JOIN products p ON p.id = c.product_id
       JOIN reservation_items i ON i.id = c.reservation_item_id
      WHERE c.reservation_id = ? AND c.company_id = ?
      ORDER BY c.id`,
    [reservationId, cid],
  );
  // qty_per_unit e a receita historica do kit ("4 cadeiras por kit"): e ela que
  // multiplica a quantidade contratada, entao a linha nunca fica incoerente
  // com a quantidade exibida antes do nome do kit.
  const porItem = new Map<number, { product_id: number; name: string; qty_per_unit: number }[]>();
  for (const row of rows) {
    if (row.product_id === row.item_product_id) continue;
    const lista = porItem.get(row.reservation_item_id) ?? [];
    const porUnidade = Number(row.qty_per_unit) || 0;
    if (porUnidade > 0) lista.push({ product_id: row.product_id, name: row.product_name, qty_per_unit: porUnidade });
    porItem.set(row.reservation_item_id, lista);
  }
  return porItem;
}

/** Total de pecas fisicas que saem do galpao, util para carga e conferencia. */
export function pecasFisicas(itens: ItemResumo[]): number {
  return itens.reduce(
    (soma, i) => soma + (i.componentes.length > 0 ? i.componentes.reduce((s, c) => s + c.qty, 0) : i.qty),
    0,
  );
}
