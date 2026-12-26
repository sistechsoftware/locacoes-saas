import Link from "next/link";
import { requireModule } from "@/lib/auth";
import { ehAdmin } from "@/lib/roles";
import { dateBR, dataHoraBR, money, today } from "@/lib/format";
import { Alerta, Badge, Card, Empty, Field, Grid, LinkButton, PageHeader, Section, Stat } from "@/components/ui";
import { Tabs } from "@/components/List";
import { SubmitButton } from "@/components/SubmitButton";
import MoneyInput from "@/components/MoneyInput";
import { CERTIFICADO_PUBLICO_VAZIO, obterCertificadoParaTela } from "./dados";
import {
  listarArquivosDaNota,
  listarDpsFiscais,
  listarEventosFiscais,
  listarNotasFiscais,
  listarOperacoesFiscais,
  listarServicosFiscais,
  listarTomadoresFiscais,
  obterConfigFiscal,
  reservaParaEmissao,
  resumoFiscal,
} from "@/lib/fiscal/db";
import { MOTIVOS_CANCELAMENTO } from "@/lib/fiscal/dps";
import { STATUS_DPS_LABEL, STATUS_NFSE_LABEL } from "@/lib/fiscal/types";
import { novoTokEmissao } from "./dados";
import {
  alternarServicoFiscalAction,
  cancelarNfseAction,
  consultarDpsAction,
  consultarNfseAction,
  emitirNfseAction,
  removerCertificadoAction,
  salvarCertificadoAction,
  salvarConfiguracaoFiscalAction,
  salvarServicoFiscalAction,
} from "./actions";

export const dynamic = "force-dynamic";

const TOM_STATUS: Record<string, "verde" | "ambar" | "vermelho" | "cinza"> = {
  autorizada: "verde",
  cancelada: "cinza",
  processando: "ambar",
  enviando: "ambar",
  rejeitada: "vermelho",
  falha: "vermelho",
  rascunho: "cinza",
};

export default async function FiscalPage({
  searchParams,
}: {
  searchParams: Promise<{
    aba?: string;
    erro?: string;
    ok?: string;
    reserva?: string;
  }>;
}) {
  const ctx = await requireModule("fiscal");
  const cid = ctx.companyId;
  const admin = ehAdmin(ctx.role);
  const sp = await searchParams;
  const aba = sp.aba === "emitir" || sp.aba === "notas" || sp.aba === "config" ? sp.aba : "visao";

  const [config, resumo, certificado, servicos, tomadores, notas, dps, eventos, operacoes] = await Promise.all([
    obterConfigFiscal(cid),
    resumoFiscal(cid),
    obterCertificadoParaTela(cid),
    listarServicosFiscais(cid, true),
    listarTomadoresFiscais(cid),
    listarNotasFiscais(cid, 200),
    listarDpsFiscais(cid, 100),
    listarEventosFiscais(cid),
    listarOperacoesFiscais(cid, 50),
  ]);

  const reserva = aba === "emitir" && sp.reserva ? await reservaParaEmissao(cid, Number(sp.reserva) || 0) : null;
  const arquivosPorNota = new Map<number, any[]>();
  if (aba === "notas") {
    for (const n of notas) arquivosPorNota.set(n.id, await listarArquivosDaNota(cid, n.id));
  }
  const dpsPendentes = dps.filter((d) => ["enviando", "processando", "rejeitada", "falha"].includes(d.status));
  const tok = novoTokEmissao(cid);

  return (
    <div className="space-y-4">
      <PageHeader
        title="Fiscal"
        subtitle="NFS-e Nacional · emissão, consulta, cancelamento e documentos fiscais"
        action={
          <>
            <LinkButton href={`/fiscal?aba=emitir${sp.reserva ? `&reserva=${sp.reserva}` : ""}`} variant="primario">
              + Emitir NFS-e
            </LinkButton>
            <LinkButton href="/fiscal?aba=notas" variant="secundario">
              Notas emitidas
            </LinkButton>
          </>
        }
      />

      {sp.erro && <Alerta tone="vermelho" title="Não foi possível concluir">{sp.erro}</Alerta>}
      {sp.ok && <Alerta tone="verde" title="Fiscal">{sp.ok}</Alerta>}

      <Tabs
        items={[
          { value: "visao", label: "Visão geral" },
          { value: "emitir", label: "Emitir NFS-e" },
          { value: "notas", label: "Notas emitidas", count: notas.length },
          { value: "config", label: "Configurações fiscais" },
        ]}
        current={aba}
        base="/fiscal"
      />

      {aba === "visao" && (
        <div className="space-y-4">
          {!config && (
            <Alerta tone="ambar" title="Primeiro passo">
              Cadastre os dados fiscais da empresa em <b>Configurações fiscais</b> e importe o certificado digital A1.
            </Alerta>
          )}
          {config && !config.emission_enabled && (
            <Alerta tone="ambar">A emissão está desativada nas configurações fiscais.</Alerta>
          )}
          {(!certificado || certificado.situacao === "ausente") && (
            <Alerta tone="ambar">Nenhum certificado A1 ativo. Sem certificado não é possível assinar nem enviar DPS.</Alerta>
          )}
          {certificado.situacao === "expirado" && (
            <Alerta tone="vermelho">Certificado expirado em {certificado.validUntil.slice(0, 10)}. Importe um novo certificado.</Alerta>
          )}
          {certificado.situacao === "expirando" && (
            <Alerta tone="ambar">Certificado vence em breve ({certificado.validUntil.slice(0, 10)}).</Alerta>
          )}

          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-5">
            <Stat label="NFS-e autorizadas" value={resumo.autorizadas} tone="verde" hint={`${resumo.totalNotas} nota(s) no total`} href="/fiscal?aba=notas" />
            <Stat label="Canceladas" value={resumo.canceladas} hint="confirmadas oficialmente" />
            <Stat label="Valor autorizado" value={money(resumo.valorAutorizadoCents)} hint="notas não canceladas" />
            <Stat label="No mês" value={money(resumo.valorMesCents)} hint="autorizado neste mês" />
            <Stat label="Pendências" value={resumo.pendentes + resumo.rejeitadas} tone={resumo.pendentes + resumo.rejeitadas > 0 ? "vermelho" : undefined} hint="DPS aguardando ou rejeitada" href="/fiscal?aba=notas" />
          </div>

          <div className="grid gap-4 lg:grid-cols-2">
            <Section title="Ambiente e certificado">
              <ul className="divide-y divide-nuvem-200 text-sm">
                <li className="flex justify-between gap-3 py-2">
                  <span className="text-stone-500">Ambiente de emissão</span>
                  <Badge tone={config?.environment === "producao" ? "verde" : "ambar"}>
                    {config?.environment === "producao" ? "Produção" : "Homologação (produção restrita)"}
                  </Badge>
                </li>
                <li className="flex justify-between gap-3 py-2">
                  <span className="text-stone-500">Empresa</span>
                  <span className="text-right font-medium text-tinta-900">{config?.legal_name || "Não cadastrada"}</span>
                </li>
                <li className="flex justify-between gap-3 py-2">
                  <span className="text-stone-500">CNPJ / município (IBGE)</span>
                  <span className="text-right font-medium text-tinta-900">{config?.cnpj || "—"} · {config?.municipality_ibge || "—"}</span>
                </li>
                <li className="flex justify-between gap-3 py-2">
                  <span className="text-stone-500">Certificado A1</span>
                  <span className="text-right font-medium text-tinta-900">
                    {certificado && certificado.situacao !== "ausente"
                      ? `${certificado.subjectCn || certificado.label} · até ${certificado.validUntil.slice(0, 10)}`
                      : "Ausente"}
                  </span>
                </li>
              </ul>
              <div className="mt-3 flex flex-wrap gap-2">
                <LinkButton href="/fiscal?aba=config" variant="secundario">Configurações fiscais</LinkButton>
                {admin && <LinkButton href="/fiscal?aba=emitir" variant="sucesso">Emitir NFS-e</LinkButton>}
              </div>
            </Section>

            <Section title="Últimas operações fiscais">
              {operacoes.length === 0 ? (
                <Empty>Nenhuma operação registrada ainda.</Empty>
              ) : (
                <ul className="divide-y divide-nuvem-200">
                  {operacoes.slice(0, 10).map((o) => (
                    <li key={o.id} className="py-2 text-sm">
                      <p className="font-medium text-tinta-900">{o.operation} · {o.entity} {o.entity_id ? `#${o.entity_id}` : ""}</p>
                      <p className="text-xs text-stone-500">
                        {dataHoraBR(o.created_at)} · {o.user_name || "sistema"} · {o.status}
                        {o.detail ? ` · ${o.detail}` : ""}
                      </p>
                    </li>
                  ))}
                </ul>
              )}
            </Section>
          </div>
        </div>
      )}

      {aba === "emitir" && (
        <div className="space-y-4">
          {!admin && <Alerta tone="ambar">A emissão de NFS-e é restrita ao administrador da empresa.</Alerta>}
          {!config || !certificado || certificado.situacao === "ausente" || certificado.situacao === "expirado" ? (
            <Alerta tone="ambar" title="Emissão indisponível">
              A emissão exige configuração fiscal completa, emissão ativada e certificado A1 válido. Ajuste em Configurações fiscais.
            </Alerta>
          ) : null}
          {reserva && (
            <Alerta tone="azul" title={`Emissão a partir da reserva ${reserva.number}`}>
              Os dados do tomador foram pré-preenchidos com o cliente da reserva. Confira CPF/CNPJ, endereço, município (IBGE) e UF antes de emitir.
              A descrição e o código de serviço vêm do serviço fiscal escolhido — o sistema não presume tributação de locação (Súmula Vinculante 31).
            </Alerta>
          )}

          <Section title="Dados da emissão">
            <form action={emitirNfseAction} className="space-y-3">
              <input type="hidden" name="tok" value={tok} />
              <input type="hidden" name="source_type" value={reserva ? "reservation" : "manual"} />
              {reserva && <input type="hidden" name="source_id" value={reserva.id} />}

              <Grid>
                <Field label="Serviço fiscal *" className="sm:col-span-2">
                  <select name="service_config_id" required className="campo" defaultValue={servicos.find((s) => s.active)?.id ?? ""}>
                    <option value="" disabled>Selecione o serviço configurado…</option>
                    {servicos.filter((s) => s.active).map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name} · código {s.service_code} · ISS {String(s.iss_rate).replace(".", ",")}%
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label="Valor do serviço (R$) *">
                  <MoneyInput name="amount" defaultCents={reserva?.total_cents ? Number(reserva.total_cents) : undefined} required className="campo" />
                </Field>
                <Field label="Competência *" hint="Data em que o serviço foi prestado (AAAA-MM-DD).">
                  <input name="competence_date" type="date" defaultValue={today()} required className="campo" />
                </Field>
                <Field label="Descrição do serviço" hint="Opcional — vazio usa a descrição do serviço fiscal." className="sm:col-span-2">
                  <input name="description" maxLength={2000} className="campo" />
                </Field>
              </Grid>

              <h3 className="pt-2 text-sm font-bold uppercase tracking-wide text-stone-600">Tomador do serviço</h3>
              <Grid>
                <Field label="CPF/CNPJ *">
                  <input name="taker_doc" defaultValue={reserva?.customer_doc ?? ""} required className="campo" inputMode="numeric" />
                </Field>
                <Field label="Nome / razão social *">
                  <input name="taker_name" defaultValue={reserva?.customer_name ?? ""} required className="campo" />
                </Field>
                <Field label="E-mail">
                  <input name="taker_email" type="email" defaultValue={reserva?.customer_email ?? ""} className="campo" />
                </Field>
                <Field label="Telefone">
                  <input name="taker_phone" defaultValue={reserva?.customer_phone ?? ""} className="campo" />
                </Field>
                <Field label="Endereço *" className="sm:col-span-2">
                  <input name="taker_street" defaultValue={reserva?.customer_address ?? ""} required className="campo" />
                </Field>
                <Field label="Número *">
                  <input name="taker_number" required className="campo" />
                </Field>
                <Field label="Complemento">
                  <input name="taker_complement" className="campo" />
                </Field>
                <Field label="Bairro *">
                  <input name="taker_district" defaultValue={reserva?.customer_district ?? ""} required className="campo" />
                </Field>
                <Field label="Município *">
                  <input name="taker_city" defaultValue={reserva?.customer_city ?? config?.address_city ?? ""} required className="campo" />
                </Field>
                <Field label="UF *">
                  <input name="taker_state" defaultValue={config?.address_state ?? ""} maxLength={2} required className="campo" />
                </Field>
                <Field label="CEP">
                  <input name="taker_zip" defaultValue={reserva?.customer_zip ?? ""} className="campo" inputMode="numeric" />
                </Field>
                <Field label="Município IBGE *" hint="7 dígitos do município do tomador.">
                  <input name="taker_municipality_ibge" defaultValue={config?.municipality_ibge ?? ""} required className="campo" inputMode="numeric" />
                </Field>
              </Grid>

              {tomadores.length > 0 && (
                <p className="text-xs text-stone-500">
                  O tomador identificado pelo CPF/CNPJ é atualizado/registrado automaticamente para a empresa.
                </p>
              )}

              <Alerta tone="azul">
                A emissão só é confirmada após a autorização oficial do ambiente nacional. Em caso de timeout, a DPS fica
                &quot;aguardando confirmação&quot; e deve ser consultada — não envie novamente.
              </Alerta>
              <SubmitButton variant="sucesso" className="w-full sm:w-auto" disabled={!admin || !config || !certificado || certificado.situacao === "expirado"}>
                Gerar, assinar e enviar DPS
              </SubmitButton>
            </form>
          </Section>

          <Section title="Histórico das últimas DPS">
            {dps.length === 0 ? (
              <Empty>Nenhuma DPS gerada ainda.</Empty>
            ) : (
              <ul className="divide-y divide-nuvem-200">
                {dps.slice(0, 15).map((d) => (
                  <li key={d.id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
                    <div className="min-w-0">
                      <p className="font-semibold text-tinta-900">
                        DPS {d.series}/{d.number} · {d.taker_name} · {money(d.amount_cents)}
                      </p>
                      <p className="break-all text-xs text-stone-500">
                        {d.environment === "producao" ? "Produção" : "Homologação"} · {d.dps_id}
                        {d.error_message ? ` · ${d.error_message}` : ""}
                      </p>
                    </div>
                    <Badge tone={TOM_STATUS[d.status] ?? "cinza"}>{STATUS_DPS_LABEL[d.status] ?? d.status}</Badge>
                  </li>
                ))}
              </ul>
            )}
          </Section>
        </div>
      )}

      {aba === "notas" && (
        <div className="space-y-4">
          {dpsPendentes.length > 0 && (
            <Section title={`DPS aguardando confirmação ou rejeitadas (${dpsPendentes.length})`}>
              <ul className="divide-y divide-nuvem-200">
                {dpsPendentes.map((d) => (
                  <li key={d.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-tinta-900">
                        DPS {d.series}/{d.number} · {d.taker_name} · {money(d.amount_cents)}
                      </p>
                      <p className="break-all text-xs text-stone-500">
                        {STATUS_DPS_LABEL[d.status] ?? d.status} · {d.dps_id}
                        {d.error_message ? ` · ${d.error_message}` : ""}
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <Badge tone={TOM_STATUS[d.status] ?? "cinza"}>{STATUS_DPS_LABEL[d.status] ?? d.status}</Badge>
                      {admin && ["enviando", "processando"].includes(d.status) && (
                        <form action={consultarDpsAction}>
                          <input type="hidden" name="id" value={d.id} />
                          <SubmitButton variant="secundario" className="px-2.5 py-1 text-xs">Consultar DPS</SubmitButton>
                        </form>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            </Section>
          )}

          <Section title={`Notas emitidas (${notas.length})`}>
            {notas.length === 0 ? (
              <Empty>Nenhuma NFS-e autorizada ainda. Emita pela aba Emitir NFS-e.</Empty>
            ) : (
              <ul className="divide-y divide-nuvem-200">
                {notas.map((n) => {
                  const arquivos = arquivosPorNota.get(n.id) ?? [];
                  const xml = arquivos.find((a) => a.kind === "xml");
                  const pdf = arquivos.find((a) => a.kind === "danfse");
                  return (
                    <li key={n.id} className="space-y-2 py-3">
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0">
                          <p className="flex flex-wrap items-center gap-2 text-sm font-semibold text-tinta-900">
                            <Badge tone={TOM_STATUS[n.status] ?? "cinza"}>{STATUS_NFSE_LABEL[n.status] ?? n.status}</Badge>
                            NFS-e {n.number || "—"} · {n.taker_name}
                          </p>
                          <p className="text-xs text-stone-500">
                            Emissão {dateBR(n.issue_at)} · Competência {dateBR(n.competence_date)} · {n.environment === "producao" ? "Produção" : "Homologação"}
                          </p>
                          <p className="break-all text-xs text-stone-500">Chave: {n.access_key}</p>
                          {n.protocol && <p className="text-xs text-stone-500">Protocolo: {n.protocol}</p>}
                          {n.status === "cancelada" && n.cancellation_reason && (
                            <p className="text-xs text-stone-500">Cancelamento: {n.cancellation_reason}</p>
                          )}
                        </div>
                        <span className="shrink-0 font-bold text-tinta-900">{money(n.amount_cents)}</span>
                      </div>

                      <div className="flex flex-wrap gap-2">
                        {xml && (
                          <Link
                            href={`/api/fiscal/documento/${xml.file_id}?download=1`}
                            className="rounded-xl border border-nuvem-300 bg-white px-2.5 py-1 text-xs font-semibold text-tinta-900"
                          >
                            Baixar XML
                          </Link>
                        )}
                        {pdf && (
                          <Link
                            href={`/api/fiscal/documento/${pdf.file_id}?download=1`}
                            className="rounded-xl border border-nuvem-300 bg-white px-2.5 py-1 text-xs font-semibold text-tinta-900"
                          >
                            Baixar DANFSe (PDF)
                          </Link>
                        )}
                        {admin && (
                          <form action={consultarNfseAction}>
                            <input type="hidden" name="id" value={n.id} />
                            <SubmitButton variant="secundario" className="px-2.5 py-1 text-xs">Consultar situação</SubmitButton>
                          </form>
                        )}
                      </div>

                      {admin && n.status === "autorizada" && (
                        <details className="mt-1">
                          <summary className="cursor-pointer text-xs font-semibold text-red-700">Cancelar NFS-e</summary>
                          <form action={cancelarNfseAction} className="mt-2 grid gap-2 rounded-xl border border-red-200 bg-red-50/40 p-3 sm:grid-cols-2">
                            <input type="hidden" name="id" value={n.id} />
                            <label className="block">
                              <span className="rotulo">Motivo *</span>
                              <select name="c_motivo" required className="campo" defaultValue="">
                                <option value="" disabled>Selecione…</option>
                                {MOTIVOS_CANCELAMENTO.map((m) => (
                                  <option key={m.value} value={m.value}>{m.value} — {m.label}</option>
                                ))}
                              </select>
                            </label>
                            <label className="block">
                              <span className="rotulo">Justificativa *</span>
                              <input name="x_motivo" required minLength={5} maxLength={255} className="campo" />
                            </label>
                            <div className="sm:col-span-2">
                              <SubmitButton variant="perigo" confirm="Enviar o pedido de cancelamento ao ambiente nacional? A nota só muda para cancelada após a confirmação oficial.">
                                Enviar cancelamento
                              </SubmitButton>
                            </div>
                          </form>
                        </details>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </Section>

          <Section title="Eventos técnicos recentes">
            {eventos.length === 0 ? (
              <Empty>Nenhum evento registrado.</Empty>
            ) : (
              <ul className="divide-y divide-nuvem-200">
                {eventos.slice(0, 20).map((e) => (
                  <li key={e.id} className="py-2 text-xs">
                    <span className="font-semibold text-tinta-900">{e.type}</span> · {dataHoraBR(e.created_at)}
                    {e.protocol ? ` · protocolo ${e.protocol}` : ""}
                    {e.detail ? ` · ${e.detail}` : ""}
                  </li>
                ))}
              </ul>
            )}
          </Section>
        </div>
      )}

      {aba === "config" && (
        <div className="space-y-4">
          {!admin && <Alerta tone="ambar">As configurações fiscais são editáveis apenas pelo administrador da empresa.</Alerta>}

          <Section title="Cadastro fiscal da empresa">
            <form action={salvarConfiguracaoFiscalAction} className="space-y-3">
              <Grid>
                <Field label="Razão social *">
                  <input name="legal_name" defaultValue={config?.legal_name ?? ""} required disabled={!admin} className="campo" />
                </Field>
                <Field label="Nome fantasia">
                  <input name="trade_name" defaultValue={config?.trade_name ?? ""} disabled={!admin} className="campo" />
                </Field>
                <Field label="CNPJ *">
                  <input name="cnpj" defaultValue={config?.cnpj ?? ""} required disabled={!admin} className="campo" inputMode="numeric" />
                </Field>
                <Field label="Inscrição municipal">
                  <input name="municipal_registration" defaultValue={config?.municipal_registration ?? ""} disabled={!admin} className="campo" />
                </Field>
                <Field label="Endereço fiscal *" className="sm:col-span-2">
                  <input name="address_street" defaultValue={config?.address_street ?? ""} required disabled={!admin} className="campo" />
                </Field>
                <Field label="Número *">
                  <input name="address_number" defaultValue={config?.address_number ?? ""} required disabled={!admin} className="campo" />
                </Field>
                <Field label="Complemento">
                  <input name="address_complement" defaultValue={config?.address_complement ?? ""} disabled={!admin} className="campo" />
                </Field>
                <Field label="Bairro">
                  <input name="address_district" defaultValue={config?.address_district ?? ""} disabled={!admin} className="campo" />
                </Field>
                <Field label="Município *">
                  <input name="address_city" defaultValue={config?.address_city ?? ""} required disabled={!admin} className="campo" />
                </Field>
                <Field label="Código IBGE do município *" hint="7 dígitos (Uberlândia-MG = 3170206).">
                  <input name="municipality_ibge" defaultValue={config?.municipality_ibge ?? ""} required disabled={!admin} className="campo" inputMode="numeric" />
                </Field>
                <Field label="UF *">
                  <input name="address_state" defaultValue={config?.address_state ?? ""} required maxLength={2} disabled={!admin} className="campo" />
                </Field>
                <Field label="CEP">
                  <input name="address_zip" defaultValue={config?.address_zip ?? ""} disabled={!admin} className="campo" inputMode="numeric" />
                </Field>
                <Field label="Regime tributário *">
                  <select name="tax_regime" defaultValue={config?.tax_regime ?? ""} required disabled={!admin} className="campo">
                    <option value="" disabled>Selecione…</option>
                    <option value="MEI">MEI</option>
                    <option value="SIMPLES_NACIONAL">Simples Nacional</option>
                    <option value="LUCRO_PRESUMIDO">Lucro Presumido</option>
                    <option value="LUCRO_REAL">Lucro Real</option>
                    <option value="IMUNE">Imune</option>
                    <option value="ISENTA">Isenta</option>
                  </select>
                </Field>
                <Field label="Enquadramento tributário *">
                  <select name="tax_framework" defaultValue={config?.tax_framework ?? ""} required disabled={!admin} className="campo">
                    <option value="" disabled>Selecione…</option>
                    <option value="MEI">MEI</option>
                    <option value="MICROEMPRESA">Microempresa</option>
                    <option value="EMPRESA_PEQUENO_PORTE">Empresa de pequeno porte</option>
                    <option value="SIMPLES_NACIONAL">Simples Nacional</option>
                    <option value="LUCRO_PRESUMIDO">Lucro Presumido</option>
                    <option value="LUCRO_REAL">Lucro Real</option>
                    <option value="IMUNE">Imune</option>
                    <option value="ISENTA">Isenta</option>
                  </select>
                </Field>
                <Field label="Ambiente de emissão *" hint="Comece sempre por Homologação (produção restrita).">
                  <select name="environment" defaultValue={config?.environment ?? "homologacao"} required disabled={!admin} className="campo">
                    <option value="homologacao">Homologação (produção restrita)</option>
                    <option value="producao">Produção</option>
                  </select>
                </Field>
                <Field label="Série da DPS *">
                  <input name="dps_series" defaultValue={config?.dps_series ?? "1"} required disabled={!admin} className="campo" inputMode="numeric" />
                </Field>
              </Grid>
              <label className="flex items-center gap-2 text-sm text-stone-700">
                <input type="checkbox" name="emission_enabled" value="1" defaultChecked={!!config?.emission_enabled} disabled={!admin} className="h-4 w-4" />
                <span>Habilitar emissão de NFS-e para esta empresa</span>
              </label>
              <p className="text-xs text-stone-500">
                Nenhum código de serviço, alíquota ou regime é fixado no sistema: tudo que a DPS envia vem do cadastro fiscal e dos serviços abaixo.
                A locação pura de bens móveis exige atenção à Súmula Vinculante 31 do STF — o sistema não presume tributação pelo ISS.
              </p>
              {admin && <SubmitButton>Salvar configuração fiscal</SubmitButton>}
            </form>
          </Section>

          <Section title="Certificado digital A1">
            {certificado && certificado.situacao !== "ausente" ? (
              <div className="space-y-2">
                <p className="flex flex-wrap items-center gap-2 text-sm">
                  <Badge tone={certificado.situacao === "valido" ? "verde" : certificado.situacao === "expirando" ? "ambar" : "vermelho"}>
                    {certificado.situacao === "valido" ? "Válido" : certificado.situacao === "expirando" ? "Vencendo" : "Expirado"}
                  </Badge>
                  <span className="font-semibold text-tinta-900">{certificado.subjectCn || certificado.label}</span>
                </p>
                <p className="text-xs text-stone-500">
                  Titular do certificado (CN) · emissor {certificado.issuerCn || "—"} · serial {certificado.serialNumber} · validade{" "}
                  {certificado.validFrom.slice(0, 10)} a {certificado.validUntil.slice(0, 10)}
                </p>
                <p className="text-xs text-stone-500">
                  A chave privada e o certificado ficam cifrados no banco (AES-GCM). A senha e o arquivo original não são armazenados.
                </p>
                {admin && (
                  <form action={removerCertificadoAction}>
                    <SubmitButton variant="perigo" confirm="Remover o certificado ativo? Sem certificado a empresa não emite NFS-e." className="px-3 py-1.5 text-xs">
                      Remover certificado
                    </SubmitButton>
                  </form>
                )}
              </div>
            ) : (
              <p className="text-sm text-stone-600">Nenhum certificado A1 ativo.</p>
            )}
            {admin && (
              <details className="mt-3" open={!certificado || certificado.situacao === "ausente"}>
                <summary className="cursor-pointer text-sm font-semibold text-marca-600">
                  {certificado && certificado.situacao !== "ausente" ? "Substituir certificado A1" : "Importar certificado A1"}
                </summary>
                <form action={salvarCertificadoAction} className="mt-3 space-y-3" encType="multipart/form-data">
                  <Grid>
                    <Field label="Arquivo do certificado A1 *" hint=".pfx/.p12 com PBES2/AES, ou PEM contendo CERTIFICATE e PRIVATE KEY (PKCS#8)." className="sm:col-span-2">
                      <input type="file" name="certificado" accept=".pfx,.p12,.pem,.crt" required className="campo" />
                    </Field>
                    <Field label="Senha do certificado *">
                      <input type="password" name="senha" autoComplete="off" required className="campo" />
                    </Field>
                    <Field label="Rótulo">
                      <input name="label" maxLength={80} placeholder="Ex.: Certificado matriz" className="campo" />
                    </Field>
                  </Grid>
                  <p className="text-xs text-stone-500">
                    O arquivo é aberto em memória e descartado. A senha não é gravada. Certificado expirado é recusado na importação.
                  </p>
                  <SubmitButton>Importar e validar certificado</SubmitButton>
                </form>
              </details>
            )}
          </Section>

          <Section title="Serviços fiscais configurados">
            <form action={salvarServicoFiscalAction} className="mb-4 grid grid-cols-2 gap-2 rounded-xl border border-nuvem-300 bg-white p-3">
              <input name="name" placeholder="Nome interno (ex.: Locação com montagem) *" required className="campo col-span-2" />
              <input name="service_code" placeholder="Código de tributação nacional (6 dígitos) *" required className="campo" inputMode="numeric" />
              <input name="municipal_tax_code" placeholder="Código de tributação municipal (3 dígitos, opcional)" className="campo" inputMode="numeric" />
              <input name="iss_rate" placeholder="Alíquota ISS (%) — ex.: 5" required className="campo" inputMode="decimal" />
              <input name="incidence_municipality_ibge" placeholder="Município de incidência (IBGE, 7 dígitos) *" required className="campo" inputMode="numeric" />
              <select name="withholding_indicator" defaultValue="nao" className="campo">
                <option value="nao">Sem retenção de ISS</option>
                <option value="sim">Com retenção de ISS</option>
              </select>
              <select name="issqn_taxation" defaultValue="1" className="campo">
                <option value="1">Tributação ISSQN: operação tributável (1)</option>
                <option value="4">Tributação ISSQN: não incidência (4)</option>
              </select>
              <input name="nbs_code" placeholder="Código NBS (9 dígitos) *" className="campo" inputMode="numeric" />
              <input name="description" placeholder="Descrição do serviço (vai na DPS) *" required className="campo col-span-2" />
              <input name="ibscbs_cst" placeholder="CST IBS/CBS (3 dígitos) * — ex.: 000" className="campo" inputMode="numeric" />
              <input name="ibscbs_c_class_trib" placeholder="cClassTrib IBS/CBS (6 dígitos) * — ex.: 000001" className="campo" inputMode="numeric" />
              <input name="ibscbs_c_ind_op" placeholder="cIndOp IBS/CBS (6 dígitos, Anexo VII) * — ex.: 010106" className="campo" inputMode="numeric" />
              <input name="ibscbs_ncm" placeholder="NCM do bem móvel (8 dígitos, só 99.04.01)" className="campo" inputMode="numeric" />
              <input name="ibscbs_ncm_desc" placeholder="Descrição do bem móvel locado" className="campo" />
              <input name="ibscbs_ncm_qty" placeholder="Quantidade de bens móveis (1 a 999)" className="campo" inputMode="numeric" />
              <input name="approx_tax_fed" placeholder="Tributos aprox. federais (%)" className="campo" inputMode="decimal" />
              <input name="approx_tax_est" placeholder="Tributos aprox. estaduais (%)" className="campo" inputMode="decimal" />
              <input name="approx_tax_mun" placeholder="Tributos aprox. municipais (%)" className="campo" inputMode="decimal" />
              <div className="col-span-2">
                <SubmitButton variant="secundario" className="w-full" disabled={!admin}>Adicionar serviço fiscal</SubmitButton>
              </div>
            </form>
            {servicos.length === 0 ? (
              <Empty>Nenhum serviço fiscal cadastrado. Sem serviço configurado não é possível emitir.</Empty>
            ) : (
              <ul className="divide-y divide-nuvem-200">
                {servicos.map((s) => (
                  <li key={s.id} className="py-3">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="text-sm font-semibold text-tinta-900">
                          {s.name} {s.active ? <Badge tone="verde">ativo</Badge> : <Badge tone="cinza">inativo</Badge>}
                        </p>
                        <p className="text-xs text-stone-500">
                          Cód. nacional {s.service_code}
                          {s.municipal_tax_code ? ` · municipal ${s.municipal_tax_code}` : ""} · ISS {String(s.iss_rate).replace(".", ",")}% · IBGE {s.incidence_municipality_ibge}
                          {s.withholding_indicator === "sim" ? " · retenção" : ""}
                          {` · ISSQN ${s.issqn_taxation ?? "1"}`}
                          {s.ibscbs_cst ? ` · CST ${s.ibscbs_cst} · cClassTrib ${s.ibscbs_c_class_trib} · cIndOp ${s.ibscbs_c_ind_op}` : ""}
                          {s.ibscbs_ncm ? ` · NCM ${s.ibscbs_ncm} (${s.ibscbs_ncm_qty}x ${s.ibscbs_ncm_desc})` : ""}
                          {` · pTotTrib ${String(s.approx_tax_fed ?? 0).replace(".", ",")}/${String(s.approx_tax_est ?? 0).replace(".", ",")}/${String(s.approx_tax_mun ?? 0).replace(".", ",")}`}
                        </p>
                        <p className="text-xs text-stone-500">{s.description}</p>
                      </div>
                      {admin && (
                        <form action={alternarServicoFiscalAction}>
                          <input type="hidden" name="id" value={s.id} />
                          <input type="hidden" name="ativo" value={s.active ? "0" : "1"} />
                          <SubmitButton variant="secundario" className="px-2.5 py-1 text-xs">{s.active ? "Desativar" : "Reativar"}</SubmitButton>
                        </form>
                      )}
                    </div>
                    {admin && (
                      <details className="mt-1">
                        <summary className="cursor-pointer text-xs font-semibold text-marca-600">Editar serviço</summary>
                        <form action={salvarServicoFiscalAction} className="mt-2 grid grid-cols-2 gap-2 rounded-xl border border-nuvem-300 bg-white p-2">
                          <input type="hidden" name="id" value={s.id} />
                          <input name="name" defaultValue={s.name} required className="campo col-span-2" />
                          <input name="service_code" defaultValue={s.service_code} required className="campo" inputMode="numeric" />
                          <input name="municipal_tax_code" defaultValue={s.municipal_tax_code ?? ""} placeholder="Código de tributação municipal (3 dígitos)" className="campo" inputMode="numeric" />
                          <input name="iss_rate" defaultValue={String(s.iss_rate)} required className="campo" inputMode="decimal" />
                          <input name="incidence_municipality_ibge" defaultValue={s.incidence_municipality_ibge} required className="campo" inputMode="numeric" />
                          <select name="withholding_indicator" defaultValue={s.withholding_indicator} className="campo">
                            <option value="nao">Sem retenção de ISS</option>
                            <option value="sim">Com retenção de ISS</option>
                          </select>
                          <select name="issqn_taxation" defaultValue={s.issqn_taxation ?? "1"} className="campo">
                            <option value="1">Tributação ISSQN: operação tributável (1)</option>
                            <option value="4">Tributação ISSQN: não incidência (4)</option>
                          </select>
                          <input name="nbs_code" defaultValue={s.nbs_code ?? ""} placeholder="Código NBS (9 dígitos) *" className="campo" inputMode="numeric" />
                          <input name="description" defaultValue={s.description} required className="campo col-span-2" />
                          <input name="ibscbs_cst" defaultValue={s.ibscbs_cst ?? ""} placeholder="CST IBS/CBS (3 dígitos) * — ex.: 000" className="campo" inputMode="numeric" />
                          <input name="ibscbs_c_class_trib" defaultValue={s.ibscbs_c_class_trib ?? ""} placeholder="cClassTrib IBS/CBS (6 dígitos) * — ex.: 000001" className="campo" inputMode="numeric" />
                          <input name="ibscbs_c_ind_op" defaultValue={s.ibscbs_c_ind_op ?? ""} placeholder="cIndOp IBS/CBS (6 dígitos) * — ex.: 010106" className="campo" inputMode="numeric" />
                          <input name="ibscbs_ncm" defaultValue={s.ibscbs_ncm ?? ""} placeholder="NCM do bem móvel (8 dígitos)" className="campo" inputMode="numeric" />
                          <input name="ibscbs_ncm_desc" defaultValue={s.ibscbs_ncm_desc ?? ""} placeholder="Descrição do bem móvel locado" className="campo" />
                          <input name="ibscbs_ncm_qty" defaultValue={String(s.ibscbs_ncm_qty ?? 0)} placeholder="Quantidade de bens (1 a 999)" className="campo" inputMode="numeric" />
                          <input name="approx_tax_fed" defaultValue={String(s.approx_tax_fed ?? 0)} placeholder="Tributos aprox. federais (%)" className="campo" inputMode="decimal" />
                          <input name="approx_tax_est" defaultValue={String(s.approx_tax_est ?? 0)} placeholder="Tributos aprox. estaduais (%)" className="campo" inputMode="decimal" />
                          <input name="approx_tax_mun" defaultValue={String(s.approx_tax_mun ?? 0)} placeholder="Tributos aprox. municipais (%)" className="campo" inputMode="decimal" />
                          <div className="col-span-2">
                            <SubmitButton variant="secundario" className="w-full">Salvar serviço</SubmitButton>
                          </div>
                        </form>
                      </details>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </Section>
        </div>
      )}
    </div>
  );
}
