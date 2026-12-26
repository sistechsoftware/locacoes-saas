"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { Alerta, Badge, Field, Grid, Section } from "@/components/ui";
import { SubmitButton } from "@/components/SubmitButton";
import MoneyInput from "@/components/MoneyInput";
import { STATUS_DPS_LABEL, STATUS_NFSE_LABEL } from "@/lib/fiscal/types";
import {
  somarComponentesSelecionados,
  sugestaoComponentesFiscais,
  type PrefillReserva,
} from "@/lib/fiscal/reserva";
import { emitirNfseAction } from "./actions";

export type ServicoOpcao = {
  id: number;
  name: string;
  service_code: string;
  description: string;
  iss_rate: number;
  withholding_indicator: string;
  issqn_taxation: string;
};

type ResultadoBusca = {
  id: number;
  number: string;
  status: string;
  event_date: string | null;
  delivery_at: string | null;
  total_cents: number;
  customer_name: string;
  customer_doc: string;
  notas_count: number;
};

const STATUS_RESERVA: Record<string, string> = {
  orcamento: "Orçamento",
  pre_reserva: "Pré-reserva",
  confirmada: "Confirmada",
  entregue: "Entregue",
  em_uso: "Em uso",
  aguardando_retirada: "Aguardando retirada",
  retirada: "Retirada",
  finalizada: "Finalizada",
  cancelada: "Cancelada",
};

const brl = (cents: number) =>
  new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format((Number(cents) || 0) / 100);

const dataBR = (iso: string | null | undefined) => {
  const s = String(iso ?? "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return "—";
  const [a, m, d] = s.split("-");
  return `${d}/${m}/${a}`;
};

function sugestaoComponentes(prefill: PrefillReserva | null, servico: ServicoOpcao | null): string[] {
  if (!prefill || !servico) return [];
  return sugestaoComponentesFiscais(prefill.componentes, servico.issqn_taxation);
}

function valorDosComponentes(prefill: PrefillReserva | null, selecionados: string[]): number {
  if (!prefill) return 0;
  return somarComponentesSelecionados(prefill.componentes, selecionados);
}

export default function EmissaoForm({
  servicos,
  config,
  tok,
  reservaInicial,
  podeEmitir,
  hoje,
  temTomadores,
}: {
  servicos: ServicoOpcao[];
  config: {
    emission_enabled: boolean;
    address_city: string;
    address_state: string;
    municipality_ibge: string;
    environment: string;
  } | null;
  tok: string;
  reservaInicial: PrefillReserva | null;
  podeEmitir: boolean;
  hoje: string;
  temTomadores: boolean;
}) {
  const servicoInicial = servicos[0] ?? null;
  const [vinculo, setVinculo] = useState<PrefillReserva | null>(reservaInicial);
  const [servicoId, setServicoId] = useState<string>(servicoInicial ? String(servicoInicial.id) : "");
  const servico = useMemo(
    () => servicos.find((s) => String(s.id) === servicoId) ?? null,
    [servicos, servicoId],
  );
  const [selecionados, setSelecionados] = useState<string[]>(() =>
    sugestaoComponentes(reservaInicial, servicoInicial),
  );
  const [valorManual, setValorManual] = useState(false);

  const [amountCents, setAmountCents] = useState<number>(() =>
    valorDosComponentes(reservaInicial, sugestaoComponentes(reservaInicial, servicoInicial)),
  );
  const [deductionsCents, setDeductionsCents] = useState<number>(0);
  const [issRate, setIssRate] = useState<string>(String(servicoInicial?.iss_rate ?? ""));
  const [serviceCode, setServiceCode] = useState<string>(servicoInicial?.service_code ?? "");
  const [withholding, setWithholding] = useState<string>(
    servicoInicial?.withholding_indicator === "sim" ? "sim" : "nao",
  );
  const [competenceDate, setCompetenceDate] = useState<string>(
    reservaInicial?.reserva.event_date || hoje,
  );
  const [description, setDescription] = useState<string>(reservaInicial?.descricao ?? "");
  const [tomador, setTomador] = useState({
    doc: reservaInicial?.tomador.doc ?? "",
    name: reservaInicial?.tomador.name ?? "",
    email: reservaInicial?.tomador.email ?? "",
    phone: reservaInicial?.tomador.phone ?? "",
    street: reservaInicial?.tomador.street ?? "",
    number: reservaInicial?.tomador.number ?? "",
    complement: reservaInicial?.tomador.complement ?? "",
    district: reservaInicial?.tomador.district ?? "",
    city: reservaInicial?.tomador.city ?? config?.address_city ?? "",
    state: reservaInicial?.tomador.state ?? config?.address_state ?? "",
    zip: reservaInicial?.tomador.zip ?? "",
    municipality_ibge: reservaInicial?.tomador.municipality_ibge ?? config?.municipality_ibge ?? "",
  });
  const [permitirAdicional, setPermitirAdicional] = useState(false);

  const [termo, setTermo] = useState("");
  const [resultados, setResultados] = useState<ResultadoBusca[]>([]);
  const [buscando, setBuscando] = useState(false);
  const [erroBusca, setErroBusca] = useState("");
  const [carregando, setCarregando] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const notasExistentes = vinculo?.notas ?? [];
  const necessitaConfirmacao = notasExistentes.length > 0;

  const taxaNum = Number(String(issRate).replace(",", "."));
  const taxaValida = Number.isFinite(taxaNum) ? taxaNum : 0;
  const baseCents = Math.max(0, (amountCents || 0) - (deductionsCents || 0));
  const issCents =
    String(servico?.issqn_taxation ?? "1") === "4"
      ? 0
      : Math.round((baseCents * taxaValida) / 100);

  function aplicarServicoDefaults(s: ServicoOpcao | null) {
    if (!s) return;
    setIssRate(String(s.iss_rate ?? ""));
    setServiceCode(String(s.service_code ?? ""));
    setWithholding(s.withholding_indicator === "sim" ? "sim" : "nao");
  }

  function aplicarPrefill(p: PrefillReserva) {
    setVinculo(p);
    setTomador({
      doc: p.tomador.doc,
      name: p.tomador.name,
      email: p.tomador.email,
      phone: p.tomador.phone,
      street: p.tomador.street,
      number: p.tomador.number,
      complement: p.tomador.complement,
      district: p.tomador.district,
      city: p.tomador.city || config?.address_city || "",
      state: p.tomador.state || config?.address_state || "",
      zip: p.tomador.zip,
      municipality_ibge: p.tomador.municipality_ibge || config?.municipality_ibge || "",
    });
    setDescription(p.descricao);
    setCompetenceDate(p.reserva.event_date || hoje);
    const selecao = sugestaoComponentes(p, servico);
    setSelecionados(selecao);
    setValorManual(false);
    setAmountCents(valorDosComponentes(p, selecao));
    setDeductionsCents(0);
    setPermitirAdicional(false);
  }

  // Busca dinâmica conforme o usuário digita (com pequeno debounce).
  useEffect(() => {
    if (timer.current) clearTimeout(timer.current);
    const q = termo.trim();
    if (q.length < 1) {
      setResultados([]);
      setErroBusca("");
      setBuscando(false);
      return;
    }
    setBuscando(true);
    timer.current = setTimeout(async () => {
      try {
        const resp = await fetch(`/api/fiscal/reservas?q=${encodeURIComponent(q)}`, {
          headers: { Accept: "application/json" },
        });
        if (!resp.ok) {
          setErroBusca("Não foi possível buscar as reservas.");
          setResultados([]);
        } else {
          const data = (await resp.json()) as { resultados?: ResultadoBusca[] };
          setResultados(Array.isArray(data.resultados) ? data.resultados : []);
          setErroBusca("");
        }
      } catch {
        setErroBusca("Falha de comunicação ao buscar as reservas.");
        setResultados([]);
      } finally {
        setBuscando(false);
      }
    }, 250);
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, [termo]);

  async function selecionarReserva(id: number) {
    setCarregando(true);
    setErroBusca("");
    try {
      const resp = await fetch(`/api/fiscal/reservas/${id}`, { headers: { Accept: "application/json" } });
      if (!resp.ok) {
        setErroBusca("Não foi possível carregar os dados da reserva.");
        return;
      }
      const prefill: PrefillReserva = await resp.json();
      aplicarPrefill(prefill);
      setTermo("");
      setResultados([]);
    } catch {
      setErroBusca("Falha de comunicação ao carregar a reserva.");
    } finally {
      setCarregando(false);
    }
  }

  function alternarComponente(key: string) {
    if (!vinculo) return;
    const proximo = selecionados.includes(key)
      ? selecionados.filter((k) => k !== key)
      : [...selecionados, key];
    setSelecionados(proximo);
    setValorManual(false);
    setAmountCents(valorDosComponentes(vinculo, proximo));
  }

  function removerVinculo() {
    if (!vinculo) return;
    const ok = window.confirm(
      "Remover o vínculo com a reserva? Os dados fiscais já preenchidos no formulário serão mantidos; a reserva só deixa de estar vinculada.",
    );
    if (!ok) return;
    setVinculo(null);
    setPermitirAdicional(false);
  }

  function trocarServico(novoId: string) {
    setServicoId(novoId);
    const s = servicos.find((x) => String(x.id) === novoId) ?? null;
    aplicarServicoDefaults(s);
    if (vinculo && !valorManual) {
      const selecao = sugestaoComponentes(vinculo, s);
      setSelecionados(selecao);
      setAmountCents(valorDosComponentes(vinculo, selecao));
    }
  }

  const podeEnviar =
    podeEmitir &&
    !!config &&
    !!servico &&
    amountCents > 0 &&
    !(necessitaConfirmacao && !permitirAdicional);

  return (
    <div className="space-y-4">
      {!podeEmitir && <Alerta tone="ambar">A emissão de NFS-e é restrita ao administrador da empresa.</Alerta>}
      {!config && (
        <Alerta tone="ambar" title="Emissão indisponível">
          Cadastre a configuração fiscal da empresa em Configurações fiscais e importe um certificado A1 válido.
        </Alerta>
      )}

      <Section title="Vincular a uma reserva">
        <label className="block">
          <span className="rotulo">Vincular a uma reserva</span>
          <input
            type="text"
            value={termo}
            onChange={(e) => setTermo(e.target.value)}
            placeholder="Buscar por número da reserva, nome do cliente ou CPF/CNPJ"
            className="campo"
            autoComplete="off"
          />
        </label>
        <p className="mt-1 text-xs text-stone-500">
          Busca dinâmica na empresa atual. Selecionar uma reserva preenche tomador, itens, valores, frete, desconto e
          descrição — tudo revisável antes de emitir.
        </p>
        {erroBusca && <p className="mt-2 text-xs font-semibold text-red-700">{erroBusca}</p>}
        {buscando && <p className="mt-2 text-xs text-stone-500">Buscando…</p>}
        {carregando && <p className="mt-2 text-xs text-stone-500">Carregando dados da reserva…</p>}
        {resultados.length > 0 && (
          <ul className="mt-2 divide-y divide-nuvem-200 rounded-xl border border-nuvem-300 bg-white">
            {resultados.map((r) => (
              <li key={r.id}>
                <button
                  type="button"
                  onClick={() => selecionarReserva(r.id)}
                  className="flex w-full flex-wrap items-center justify-between gap-2 px-3 py-2 text-left text-sm hover:bg-marca-50"
                >
                  <span className="min-w-0">
                    <span className="block font-semibold text-tinta-900">
                      {r.number} · {r.customer_name || "Cliente não informado"}
                    </span>
                    <span className="block text-xs text-stone-500">
                      {r.customer_doc ? `CPF/CNPJ ${r.customer_doc} · ` : ""}
                      {dataBR(r.event_date || r.delivery_at)}
                      {r.notas_count > 0 ? ` · ${r.notas_count} NFS-e vinculada(s)` : ""}
                    </span>
                  </span>
                  <span className="shrink-0 text-right">
                    <span className="block text-sm font-bold text-tinta-900">{brl(r.total_cents)}</span>
                    <span className="block text-xs text-stone-500">{STATUS_RESERVA[r.status] ?? r.status}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
        {termo.trim().length > 0 && !buscando && resultados.length === 0 && !erroBusca && (
          <p className="mt-2 text-xs text-stone-500">Nenhuma reserva encontrada.</p>
        )}

        {vinculo && (
          <div className="mt-3 space-y-2 rounded-xl border border-nuvem-300 bg-nuvem-50 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <p className="text-sm font-bold text-tinta-900">
                  Reserva {vinculo.reserva.number} · {vinculo.tomador.name}
                </p>
                <p className="text-xs text-stone-500">
                  Status {STATUS_RESERVA[vinculo.reserva.status] ?? vinculo.reserva.status} · Evento{" "}
                  {dataBR(vinculo.reserva.event_date)} · Total {brl(vinculo.reserva.total_cents)}
                </p>
              </div>
              <button
                type="button"
                onClick={removerVinculo}
                className="rounded-xl border border-nuvem-300 bg-white px-3 py-1.5 text-xs font-semibold text-tinta-900 hover:bg-nuvem-50"
              >
                Remover vínculo
              </button>
            </div>

            {vinculo.itens.length > 0 && (
              <div>
                <p className="mb-1 text-xs font-bold uppercase tracking-wide text-stone-600">Itens e quantidades</p>
                <ul className="space-y-0.5 text-xs text-stone-700">
                  {vinculo.itens.map((i, idx) => (
                    <li key={idx} className="flex justify-between gap-2">
                      <span>
                        {i.qty}x {i.product_name}
                        {i.discount_cents > 0 ? ` (desconto ${brl(i.discount_cents)})` : ""}
                      </span>
                      <span className="shrink-0 font-semibold">{brl(i.subtotal_cents)}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {vinculo.componentes.length > 0 && (
              <div>
                <p className="mb-1 text-xs font-bold uppercase tracking-wide text-stone-600">
                  Valores da reserva — selecione o que compõe o serviço fiscal
                </p>
                <ul className="space-y-1">
                  {vinculo.componentes.map((c) => (
                    <li key={c.key} className="flex items-start justify-between gap-2 rounded-lg bg-white px-2.5 py-1.5 text-xs">
                      <label className="flex min-w-0 items-start gap-2">
                        <input
                          type="checkbox"
                          checked={selecionados.includes(c.key)}
                          onChange={() => alternarComponente(c.key)}
                          className="mt-0.5 h-4 w-4"
                        />
                        <span>
                          <span className="font-semibold text-tinta-900">{c.label}</span>
                          {c.hint ? <span className="block text-stone-500">{c.hint}</span> : null}
                        </span>
                      </label>
                      <span className={`shrink-0 font-semibold ${c.kind === "desconto" ? "text-amber-700" : "text-tinta-900"}`}>
                        {c.kind === "desconto" ? "− " : ""}
                        {brl(c.value_cents)}
                      </span>
                    </li>
                  ))}
                </ul>
                <p className="mt-1 text-[11px] text-stone-500">
                  O sistema não presume que a locação, o frete ou os adicionais são tributáveis. Confirme o enquadramento
                  fiscal (Súmula Vinculante 31) com o serviço selecionado.
                </p>
              </div>
            )}

            {vinculo.dpsPendentes.length > 0 && (
              <Alerta tone="ambar" title="Emissões pendentes ou rejeitadas desta reserva">
                <ul className="mt-1 space-y-0.5 text-xs">
                  {vinculo.dpsPendentes.map((d) => (
                    <li key={d.id}>
                      DPS {d.series}/{d.number} · {STATUS_DPS_LABEL[d.status] ?? d.status} · {brl(d.amount_cents)}
                      {d.error_message ? ` · ${d.error_message}` : ""}
                    </li>
                  ))}
                </ul>
              </Alerta>
            )}

            {notasExistentes.length > 0 && (
              <Alerta tone="ambar" title="Esta reserva já possui NFS-e emitida">
                <ul className="mt-1 space-y-0.5 text-xs">
                  {notasExistentes.map((n) => (
                    <li key={n.id}>
                      NFS-e {n.number || "—"} · {STATUS_NFSE_LABEL[n.status] ?? n.status} · {brl(n.amount_cents)} ·{" "}
                      {dataBR(n.issue_at)}
                    </li>
                  ))}
                </ul>
                <p className="mt-1 text-xs">
                  Emissões adicionais são permitidas (parciais ou justificadas), mas precisam de confirmação expressa.
                </p>
                <label className="mt-2 flex items-center gap-2 text-xs font-semibold text-tinta-900">
                  <input
                    type="checkbox"
                    checked={permitirAdicional}
                    onChange={(e) => setPermitirAdicional(e.target.checked)}
                    className="h-4 w-4"
                  />
                  Confirmo a emissão de uma nova NFS-e vinculada a esta reserva.
                </label>
              </Alerta>
            )}
          </div>
        )}
      </Section>

      <Section title="Dados da emissão">
        <form action={emitirNfseAction} className="space-y-3">
          <input type="hidden" name="tok" value={tok} />
          <input type="hidden" name="source_type" value={vinculo ? "reservation" : "manual"} />
          {vinculo && <input type="hidden" name="source_id" value={vinculo.reserva.id} />}
          <input type="hidden" name="permitir_adicional" value={necessitaConfirmacao && permitirAdicional ? "1" : "0"} />

          <Grid>
            <Field label="Serviço fiscal *" className="sm:col-span-2">
              <select
                name="service_config_id"
                required
                className="campo"
                value={servicoId}
                onChange={(e) => trocarServico(e.target.value)}
              >
                <option value="" disabled>
                  Selecione o serviço configurado…
                </option>
                {servicos.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name} · código {s.service_code} · ISS {String(s.iss_rate).replace(".", ",")}%
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Código de serviço (tributação nacional) *" hint="6 dígitos — vem do serviço fiscal, editável nesta emissão.">
              <input
                name="service_code"
                value={serviceCode}
                onChange={(e) => setServiceCode(e.target.value)}
                required
                inputMode="numeric"
                maxLength={6}
                className="campo"
              />
            </Field>
            <Field label="Alíquota de ISS (%) *" hint="Vem do serviço fiscal, editável nesta emissão.">
              <input
                name="iss_rate"
                value={issRate}
                onChange={(e) => setIssRate(e.target.value)}
                required
                inputMode="decimal"
                className="campo"
              />
            </Field>
            <Field label="Retenção de ISS">
              <select
                name="withholding_indicator"
                value={withholding}
                onChange={(e) => setWithholding(e.target.value)}
                className="campo"
              >
                <option value="nao">Sem retenção de ISS</option>
                <option value="sim">Com retenção de ISS</option>
              </select>
            </Field>
            <Field label="Competência *" hint="Data em que o serviço foi prestado.">
              <input
                name="competence_date"
                type="date"
                value={competenceDate}
                onChange={(e) => setCompetenceDate(e.target.value)}
                required
                className="campo"
              />
            </Field>
            <Field label="Valor do serviço tributável (R$) *" hint="Use os componentes da reserva ou digite o valor revisado.">
              <MoneyInput
                name="amount"
                valueCents={amountCents}
                onCentsChange={(c) => {
                  setAmountCents(c ?? 0);
                  setValorManual(true);
                }}
                required
                className="campo"
              />
            </Field>
            <Field label="Deduções (R$)" hint="Somente quando legalmente aplicáveis. Não confundir com desconto comercial.">
              <MoneyInput
                name="deductions"
                valueCents={deductionsCents}
                onCentsChange={(c) => setDeductionsCents(c ?? 0)}
                className="campo"
              />
            </Field>
            <div className="rounded-xl border border-nuvem-200 bg-nuvem-50 p-3 text-sm">
              <p className="flex justify-between gap-2">
                <span className="text-stone-600">Base de cálculo</span>
                <span className="font-bold text-tinta-900">{brl(baseCents)}</span>
              </p>
              <p className="mt-1 flex justify-between gap-2">
                <span className="text-stone-600">Valor do ISS</span>
                <span className="font-bold text-tinta-900">{brl(issCents)}</span>
              </p>
              <p className="mt-1 text-[11px] text-stone-500">
                Base = valor do serviço − deduções. ISS conforme alíquota e serviço selecionados.
              </p>
            </div>
            <Field label="Descrição fiscal *" hint="Preenchida a partir da reserva (itens e serviços) e editável." className="sm:col-span-2">
              <textarea
                name="description"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                maxLength={2000}
                rows={3}
                className="campo"
              />
            </Field>
          </Grid>

          <h3 className="pt-2 text-sm font-bold uppercase tracking-wide text-stone-600">Tomador do serviço</h3>
          <Grid>
            <Field label="CPF/CNPJ *">
              <input
                name="taker_doc"
                value={tomador.doc}
                onChange={(e) => setTomador({ ...tomador, doc: e.target.value })}
                required
                className="campo"
                inputMode="numeric"
              />
            </Field>
            <Field label="Nome / razão social *">
              <input
                name="taker_name"
                value={tomador.name}
                onChange={(e) => setTomador({ ...tomador, name: e.target.value })}
                required
                className="campo"
              />
            </Field>
            <Field label="E-mail">
              <input
                name="taker_email"
                type="email"
                value={tomador.email}
                onChange={(e) => setTomador({ ...tomador, email: e.target.value })}
                className="campo"
              />
            </Field>
            <Field label="Telefone">
              <input
                name="taker_phone"
                value={tomador.phone}
                onChange={(e) => setTomador({ ...tomador, phone: e.target.value })}
                className="campo"
              />
            </Field>
            <Field label="Endereço *" className="sm:col-span-2">
              <input
                name="taker_street"
                value={tomador.street}
                onChange={(e) => setTomador({ ...tomador, street: e.target.value })}
                required
                className="campo"
              />
            </Field>
            <Field label="Número *">
              <input
                name="taker_number"
                value={tomador.number}
                onChange={(e) => setTomador({ ...tomador, number: e.target.value })}
                required
                className="campo"
              />
            </Field>
            <Field label="Complemento">
              <input
                name="taker_complement"
                value={tomador.complement}
                onChange={(e) => setTomador({ ...tomador, complement: e.target.value })}
                className="campo"
              />
            </Field>
            <Field label="Bairro *">
              <input
                name="taker_district"
                value={tomador.district}
                onChange={(e) => setTomador({ ...tomador, district: e.target.value })}
                required
                className="campo"
              />
            </Field>
            <Field label="Município *">
              <input
                name="taker_city"
                value={tomador.city}
                onChange={(e) => setTomador({ ...tomador, city: e.target.value })}
                required
                className="campo"
              />
            </Field>
            <Field label="UF *">
              <input
                name="taker_state"
                value={tomador.state}
                onChange={(e) => setTomador({ ...tomador, state: e.target.value.toUpperCase() })}
                maxLength={2}
                required
                className="campo"
              />
            </Field>
            <Field label="CEP">
              <input
                name="taker_zip"
                value={tomador.zip}
                onChange={(e) => setTomador({ ...tomador, zip: e.target.value })}
                className="campo"
                inputMode="numeric"
              />
            </Field>
            <Field label="Município IBGE *" hint="7 dígitos do município do tomador.">
              <input
                name="taker_municipality_ibge"
                value={tomador.municipality_ibge}
                onChange={(e) => setTomador({ ...tomador, municipality_ibge: e.target.value })}
                required
                className="campo"
                inputMode="numeric"
              />
            </Field>
          </Grid>

          {temTomadores && (
            <p className="text-xs text-stone-500">
              O tomador identificado pelo CPF/CNPJ é atualizado/registrado automaticamente para a empresa.
            </p>
          )}

          <Alerta tone="azul">
            A emissão só é confirmada após a autorização oficial do ambiente nacional. Em caso de timeout, a DPS fica
            &quot;aguardando confirmação&quot; e deve ser consultada — não envie novamente. Alterações neste formulário não
            modificam a reserva nem o cadastro do cliente.
          </Alerta>
          <SubmitButton
            variant="sucesso"
            className="w-full sm:w-auto"
            disabled={!podeEnviar}
          >
            Gerar, assinar e enviar DPS
          </SubmitButton>
        </form>
      </Section>

      {necessitaConfirmacao && !permitirAdicional && (
        <p className="text-xs font-semibold text-amber-700">
          Marque a confirmação de emissão adicional acima para liberar o envio.
        </p>
      )}
    </div>
  );
}
