/**
 * Composicao financeira dos documentos imprimiveis (orcamento e reserva).
 *
 * Fonte unica de leitura para os dois PDFs: os geradores mostram os mesmos
 * numeros, na mesma ordem de calculo ja persistida pelo sistema:
 *
 *   subtotal do item = MAX(0, qty x period_qty x unit_price - discount do item)
 *   itens_cents      = soma dos subtotais dos itens (ja liquidos)
 *   total            = MAX(0, itens_cents + servicos - desconto geral)
 *
 * O desconto do item NUNCA e reaplicado no desconto geral: ele ja esta dentro
 * de items_cents. Aqui apenas se le o que esta gravado; nenhuma regra
 * comercial nova e criada e nenhum valor e recalculado para o banco.
 */
import { rotuloDesconto } from "./desconto";

export type ItemDocumentoFinanceiro = {
  qty?: number | null;
  period_qty?: number | null;
  unit_price_cents?: number | null;
  discount_cents?: number | null;
  discount_expr?: string | null;
  subtotal_cents?: number | null;
};

export type DocumentoFinanceiro = {
  items_cents?: number | null;
  freight_cents?: number | null;
  assembly_cents?: number | null;
  disassembly_cents?: number | null;
  other_cents?: number | null;
  extension_cents?: number | null;
  discount_cents?: number | null;
  discount_expr?: string | null;
  total_cents?: number | null;
};

export type ItemFinanceiro = {
  /** Valor antes do desconto do item: qty x period_qty x unit_price. */
  valorOriginalCents: number;
  /** Desconto efetivo do item (original - subtotal persistido). */
  descontoCents: number;
  /** Valor final do item: o subtotal persistido na linha. */
  valorFinalCents: number;
  temDesconto: boolean;
  /** "10% (R$ 15,00)" ou "R$ 15,00" quando o desconto e em dinheiro. */
  descontoRotulo: string;
};

export type ResumoFinanceiroDocumento = {
  /** Itens (ja com desconto de cada linha) + fretes e servicos. */
  subtotalCents: number;
  temDescontoItens: boolean;
  temDescontoGeral: boolean;
  descontoGeralCents: number;
  descontoGeralRotulo: string;
  /** Total final persistido no documento. */
  totalCents: number;
};

export type LinhaServicoDocumento = { rotulo: string; valor: number };

const num = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

/**
 * Leitura financeira de um item para impressao.
 *
 * O subtotal persistido e a fonte da verdade (reservas antigas preservadas).
 * O valor original sai da propria linha e o desconto efetivo e a diferenca
 * entre os dois, sempre limitado a zero — assim "original - desconto = final"
 * fecha ao centavo em qualquer documento, inclusive quando o desconto foi
 * limitado ao valor do item.
 */
export function itemFinanceiro(i: ItemDocumentoFinanceiro): ItemFinanceiro {
  const qty = Math.max(0, num(i.qty));
  const periodQty = Math.max(1, Math.trunc(num(i.period_qty)) || 1);
  const unit = Math.max(0, num(i.unit_price_cents));
  const original = Math.round(qty * periodQty * unit);
  const finalPersistido = Number(i.subtotal_cents);
  const final = Number.isFinite(finalPersistido)
    ? Math.max(0, Math.round(finalPersistido))
    : Math.max(0, original - Math.max(0, num(i.discount_cents)));
  const desconto = Math.max(0, original - final);
  return {
    valorOriginalCents: original,
    descontoCents: desconto,
    valorFinalCents: final,
    temDesconto: desconto > 0,
    descontoRotulo: desconto > 0 ? rotuloDesconto(desconto, i.discount_expr) : "",
  };
}

/** Servicos que entram na composicao do subtotal, na mesma ordem da tabela. */
function servicosComValor(doc: DocumentoFinanceiro): number[] {
  return [
    num(doc.freight_cents),
    num(doc.assembly_cents),
    num(doc.disassembly_cents),
    num(doc.other_cents),
    num(doc.extension_cents),
  ].filter((valor) => valor > 0);
}

/**
 * Linhas de servico exibidas na tabela (so entram as que tem valor).
 * Orcamento e reserva montam a mesma lista, mudando apenas o rotulo do frete
 * e o texto da extensao conforme a configuracao da empresa.
 */
export function linhasServicoDocumento(
  doc: DocumentoFinanceiro,
  rotulos: { frete: string; extensao: string },
): LinhaServicoDocumento[] {
  return [
    { rotulo: rotulos.frete, valor: num(doc.freight_cents) },
    { rotulo: "Montagem", valor: num(doc.assembly_cents) },
    { rotulo: "Desmontagem", valor: num(doc.disassembly_cents) },
    { rotulo: "Outros serviços", valor: num(doc.other_cents) },
    { rotulo: rotulos.extensao, valor: num(doc.extension_cents) },
  ].filter((l) => l.valor > 0);
}

/**
 * Resumo financeiro do documento.
 *
 * O subtotal e o mesmo que o sistema usou para calcular o total: items_cents
 * (que ja desconta cada item) mais os servicos. O desconto geral exibido e a
 * diferenca entre esse subtotal e o total persistido, entao nunca ha desconto
 * contado duas vezes nem centavo divergente.
 */
export function resumoFinanceiroDocumento(
  doc: DocumentoFinanceiro,
  itens: ItemDocumentoFinanceiro[] = [],
): ResumoFinanceiroDocumento {
  const itensPersistidos = Number(doc.items_cents);
  const itensCents = Number.isFinite(itensPersistidos)
    ? Math.max(0, Math.round(itensPersistidos))
    : itens.reduce((soma, i) => soma + itemFinanceiro(i).valorFinalCents, 0);
  const servicosCents = servicosComValor(doc).reduce((soma, valor) => soma + valor, 0);
  const subtotalCents = itensCents + servicosCents;

  const totalPersistido = Number(doc.total_cents);
  const totalCents = Number.isFinite(totalPersistido)
    ? Math.max(0, Math.round(totalPersistido))
    : Math.max(0, subtotalCents - Math.max(0, num(doc.discount_cents)));

  const descontoGeralCents = Math.max(0, subtotalCents - totalCents);
  const temDescontoItens = itens.some((i) => itemFinanceiro(i).temDesconto);

  return {
    subtotalCents,
    temDescontoItens,
    temDescontoGeral: descontoGeralCents > 0,
    descontoGeralCents,
    descontoGeralRotulo: descontoGeralCents > 0 ? rotuloDesconto(descontoGeralCents, doc.discount_expr) : "",
    totalCents,
  };
}
