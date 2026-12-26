/**
 * INTEGRAÇÃO RESERVAS ↔ FISCAL — funções PURAS (sem banco, sem next/*).
 *
 * Monta o pré-preenchimento da NFS-e a partir da reserva sem presumir
 * tributação: locação, frete, montagem, desmontagem, outros e extensão entram
 * como componentes SEPARADOS, para o usuário escolher o que é tributável.
 * A locação pura de bens móveis NÃO é classificada automaticamente como
 * serviço tributável (Súmula Vinculante 31).
 */
import { dateBR, money } from "../format";

export type ComponenteFiscal = {
  key: string;
  label: string;
  value_cents: number;
  kind: "soma" | "desconto";
  hint?: string;
};

export type ItemFiscalResumo = {
  qty: number;
  product_name: string;
  unit_price_cents: number;
  subtotal_cents: number;
  discount_cents: number;
};

export type NotaFiscalResumo = {
  id: number;
  number: string;
  status: string;
  issue_at: string;
  amount_cents: number;
  access_key: string;
};

export type DpsResumo = {
  id: number;
  series: string;
  number: number;
  status: string;
  amount_cents: number;
  error_message: string | null;
  created_at: string;
};

export type PrefillTomador = {
  doc: string;
  name: string;
  email: string;
  phone: string;
  street: string;
  number: string;
  complement: string;
  district: string;
  city: string;
  state: string;
  zip: string;
  municipality_ibge: string;
};

export type PrefillReserva = {
  reserva: {
    id: number;
    number: string;
    status: string;
    event_date: string;
    delivery_at: string | null;
    pickup_at: string | null;
    total_cents: number;
    items_cents: number;
    freight_cents: number;
    assembly_cents: number;
    disassembly_cents: number;
    other_cents: number;
    extension_cents: number;
    discount_cents: number;
  };
  tomador: PrefillTomador;
  componentes: ComponenteFiscal[];
  itens: ItemFiscalResumo[];
  descricao: string;
  notas: NotaFiscalResumo[];
  dpsPendentes: DpsResumo[];
};

export type EntradaPrefill = {
  reserva: any;
  itens?: any[];
  config?: { address_state?: string | null; address_city?: string | null; municipality_ibge?: string | null } | null;
  notas?: any[];
  dps?: any[];
};

const texto = (v: unknown) => String(v ?? "").trim();
const centavos = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n) : 0;
};

/** Separa "Rua X, 123" em logradouro + número, sem inventar número. */
export function separarEnderecoNumero(endereco: string): { street: string; number: string } {
  const bruto = texto(endereco);
  if (!bruto) return { street: "", number: "" };
  const m = /^(.*?)[,\s]+(\d{1,6}[A-Za-z]?)\s*$/.exec(bruto);
  if (m && m[1].trim().length >= 3) return { street: m[1].trim().replace(/[,;\s]+$/, ""), number: m[2] };
  return { street: bruto, number: "" };
}

/** Componentes de valor da reserva, todos separados e sem presunção fiscal. */
export function montarComponentesValores(reserva: any): ComponenteFiscal[] {
  const componentes: ComponenteFiscal[] = [
    { key: "itens", label: "Itens da locação", value_cents: centavos(reserva.items_cents), kind: "soma", hint: "Locação de bens móveis — não presumir ISS." },
    { key: "frete", label: "Frete", value_cents: centavos(reserva.freight_cents), kind: "soma", hint: "Só incluir se o frete integrar o serviço tributável." },
    { key: "montagem", label: "Montagem", value_cents: centavos(reserva.assembly_cents), kind: "soma", hint: "Serviço associado — classificar conforme o enquadramento." },
    { key: "desmontagem", label: "Desmontagem", value_cents: centavos(reserva.disassembly_cents), kind: "soma", hint: "Serviço associado — classificar conforme o enquadramento." },
    { key: "extensao", label: "Extensão de horário", value_cents: centavos(reserva.extension_cents), kind: "soma" },
    { key: "outros", label: "Outros valores", value_cents: centavos(reserva.other_cents), kind: "soma" },
    { key: "desconto", label: "Desconto da reserva", value_cents: centavos(reserva.discount_cents), kind: "desconto", hint: "Abatido do valor selecionado quando marcado." },
  ];
  return componentes.filter((c) => c.value_cents > 0);
}

/**
 * Sugestão de seleção de componentes conforme o enquadramento do serviço:
 * não incidência (locação pura) sugere itens + desconto; serviço tributável
 * NÃO presume nada — o usuário escolhe os componentes efetivamente tributáveis.
 */
export function sugestaoComponentesFiscais(
  componentes: ComponenteFiscal[],
  issqnTaxation: string | null | undefined,
): string[] {
  if (String(issqnTaxation ?? "1") === "4") {
    return componentes.filter((c) => c.key === "itens" || c.key === "desconto").map((c) => c.key);
  }
  return [];
}

/** Soma os componentes marcados (desconto subtrai), sem deixar o valor negativo. */
export function somarComponentesSelecionados(componentes: ComponenteFiscal[], selecionados: string[]): number {
  let total = 0;
  for (const c of componentes) {
    if (!selecionados.includes(c.key)) continue;
    total += c.kind === "desconto" ? -c.value_cents : c.value_cents;
  }
  return Math.max(0, total);
}

/** Descrição fiscal legível a partir dos itens e serviços da reserva. */
export function montarDescricaoFiscal(entrada: {
  reserva: any;
  itens?: any[];
}): string {
  const { reserva, itens = [] } = entrada;
  const partes: string[] = [];
  const numero = texto(reserva?.number);
  const itensTxt = itens
    .filter((i) => Number(i.qty) > 0)
    .map((i) => `${Number(i.qty)}x ${texto(i.product_name || i.name || `item ${i.product_id}`)}`)
    .join(", ");
  if (itensTxt) {
    partes.push(`Locação referente à reserva ${numero}${numero ? ": " : ""}${itensTxt}.`);
  } else {
    partes.push(`Reserva ${numero || reserva?.id || ""}.`.trim());
  }
  const dataEvento = texto(reserva?.event_date).slice(0, 10);
  const entrega = texto(reserva?.delivery_at);
  const retirada = texto(reserva?.pickup_at);
  const periodo: string[] = [];
  if (dataEvento) periodo.push(`Evento em ${dateBR(dataEvento)}`);
  if (entrega) periodo.push(`entrega ${dateBR(entrega.slice(0, 10))}`);
  if (retirada) periodo.push(`retirada ${dateBR(retirada.slice(0, 10))}`);
  if (periodo.length) partes.push(`${periodo.join(", ")}.`);

  const servicos: string[] = [];
  if (Number(reserva?.needs_delivery)) servicos.push("entrega");
  if (Number(reserva?.needs_pickup)) servicos.push("retirada");
  if (Number(reserva?.needs_assembly)) servicos.push("montagem");
  if (Number(reserva?.needs_disassembly)) servicos.push("desmontagem");
  if (servicos.length) partes.push(`Serviços: ${servicos.join(", ")}.`);

  if (centavos(reserva?.freight_cents) > 0) partes.push(`Frete: ${money(centavos(reserva.freight_cents))}.`);
  if (centavos(reserva?.discount_cents) > 0) partes.push(`Desconto: ${money(centavos(reserva.discount_cents))}.`);
  if (centavos(reserva?.total_cents) > 0) partes.push(`Valor total da reserva: ${money(centavos(reserva.total_cents))}.`);
  const descricao = partes.join(" ").trim();
  return descricao.length > 2000 ? descricao.slice(0, 2000) : descricao;
}

/** Monta o payload completo de pré-preenchimento (tomador, valores, itens, notas). */
export function montarPrefillReserva(entrada: EntradaPrefill): PrefillReserva {
  const { reserva: r, itens = [], config, notas = [], dps = [] } = entrada;
  const enderecoBase = texto(r.customer_address) || texto(r.address);
  const { street, number } = separarEnderecoNumero(enderecoBase);
  const tomador: PrefillTomador = {
    doc: texto(r.customer_doc),
    name: texto(r.customer_name),
    email: texto(r.customer_email),
    phone: texto(r.customer_phone || r.customer_whatsapp),
    street,
    number,
    complement: "",
    district: texto(r.customer_district) || texto(r.district),
    city: texto(r.customer_city) || texto(r.city) || texto(config?.address_city),
    state: texto(config?.address_state).toUpperCase(),
    zip: texto(r.customer_zip),
    municipality_ibge: texto(config?.municipality_ibge),
  };
  const itensResumo: ItemFiscalResumo[] = itens.map((i) => ({
    qty: Number(i.qty) || 0,
    product_name: texto(i.product_name || i.name),
    unit_price_cents: centavos(i.unit_price_cents),
    subtotal_cents: centavos(i.subtotal_cents),
    discount_cents: centavos(i.discount_cents),
  }));
  return {
    reserva: {
      id: Number(r.id),
      number: texto(r.number),
      status: texto(r.status),
      event_date: texto(r.event_date).slice(0, 10),
      delivery_at: r.delivery_at ?? null,
      pickup_at: r.pickup_at ?? null,
      total_cents: centavos(r.total_cents),
      items_cents: centavos(r.items_cents),
      freight_cents: centavos(r.freight_cents),
      assembly_cents: centavos(r.assembly_cents),
      disassembly_cents: centavos(r.disassembly_cents),
      other_cents: centavos(r.other_cents),
      extension_cents: centavos(r.extension_cents),
      discount_cents: centavos(r.discount_cents),
    },
    tomador,
    componentes: montarComponentesValores(r),
    itens: itensResumo,
    descricao: montarDescricaoFiscal({ reserva: r, itens }),
    notas: notas.map((n) => ({
      id: Number(n.id),
      number: texto(n.number),
      status: texto(n.status),
      issue_at: texto(n.issue_at),
      amount_cents: centavos(n.amount_cents),
      access_key: texto(n.access_key),
    })),
    dpsPendentes: dps.map((d) => ({
      id: Number(d.id),
      series: texto(d.series),
      number: Number(d.number) || 0,
      status: texto(d.status),
      amount_cents: centavos(d.amount_cents),
      error_message: d.error_message ?? null,
      created_at: texto(d.created_at),
    })),
  };
}

/** Base de cálculo, ISS e valor final a partir do que o usuário revisou. */
export function calcularValoresFiscais(input: {
  amountCents: number;
  deductionsCents?: number;
  issRate?: number | string;
  issqnTaxation?: string | null;
}): { amountCents: number; deductionsCents: number; baseCents: number; issAmountCents: number } {
  const amountCents = Math.max(0, Math.round(Number(input.amountCents) || 0));
  const deductionsCents = Math.min(amountCents, Math.max(0, Math.round(Number(input.deductionsCents) || 0)));
  const baseCents = Math.max(0, amountCents - deductionsCents);
  const taxa = Number(String(input.issRate ?? "0").replace(",", "."));
  const issRate = Number.isFinite(taxa) ? taxa : 0;
  const naoIncide = String(input.issqnTaxation ?? "1").trim() === "4";
  const issAmountCents = naoIncide ? 0 : Math.round((baseCents * issRate) / 100);
  return { amountCents, deductionsCents, baseCents, issAmountCents };
}
