import "server-only";
import { one, run } from "../db";
import { nowLocal } from "../format";
import { NFSE_NAMESPACE, montarDpsId, montarDpsXml, montarPedidoCancelamentoXml } from "./dps";
import { assinarXml } from "./xml-sign";
import { gerarDanfsePdf } from "./danfse";
import { ErroCertificado } from "./certificado-pkcs12";
import { obterMaterialAssinatura } from "./certificado";
import {
  ErroConfiguracaoNfse,
  ErroTransporteNfse,
  criarClienteNfse,
  interpretarRespostaAutorizacao,
  interpretarRespostaConsultaNfse,
  interpretarRespostaDps,
  interpretarRespostaEvento,
  resolverBaseNfse,
  resolverFetchFiscal,
  type ClienteNfse,
  type FetchNfse,
} from "./nfse-nacional";
import {
  alocarNumeroDps,
  atualizarXmlResposta,
  listarNotasFiscais,
  listarServicosFiscais,
  obterConfigFiscal,
  obterDpsFiscal,
  obterNotaFiscal,
  obterServicoFiscal,
  obterTomadorFiscal,
  registrarEvento,
  registrarOperacaoFiscal,
  salvarArquivoFiscal,
  salvarTomadorFiscal,
} from "./db";
import { validarServicoParaEmissao, type DadosTomador } from "./types";
import { calcularValoresFiscais } from "./reserva";

/**
 * SERVIÇO FISCAL — orquestra emissão, consulta e cancelamento de NFS-e.
 *
 * PRINCÍPIOS DE INTEGRIDADE:
 *  - uma NFS-e só nasce (fiscal_nfse) depois de resposta oficial de AUTORIZAÇÃO
 *    com chave de acesso válida; timeout ou resposta sem chave deixa a DPS em
 *    "processando" e NOVA cobrança não é enviada com a mesma chave de
 *    idempotência;
 *  - idempotência: índice único (company_id, idempotency_key) + dps_id único;
 *    reenvio do mesmo formulário devolve o estado existente sem duplicar;
 *  - concorrência: a reserva do número da DPS é UPDATE condicional e a
 *    finalização da autorização só acontece para quem muda o status da DPS
 *    (UPDATE ... WHERE status IN ('enviando','processando'));
 *  - idem para cancelamento: só altera para "cancelada" com resposta oficial;
 *  - isolamento: toda leitura/escrita carrega company_id do contexto;
 *  - erros são registrados sem senha, certificado, chave ou XML completo de
 *    assinatura em logs/mensagens.
 */

type Deps = { fetchImpl?: FetchNfse; baseUrl?: string };

async function novoCliente(companyId: number, ambiente: "homologacao" | "producao" | string, deps?: Deps): Promise<ClienteNfse> {
  const amb = ambiente === "producao" ? "producao" : "homologacao";
  const fetchImpl = deps?.fetchImpl ?? (await resolverFetchFiscal());
  const baseUrl = deps?.baseUrl ?? (await resolverBaseNfse(amb));
  return criarClienteNfse({ ambiente: amb, fetchImpl, baseUrl });
}

/**
 * ISO 8601 no fuso de Brasília (-03:00) com segundos. Recua 60 s para garantir
 * que dhEmi seja anterior ao processamento na SEFIN (regra E0008).
 */
function agoraBrasilIso(): string {
  const d = new Date(Date.now() - 60_000);
  const p: Record<string, string> = {};
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  for (const parte of fmt.formatToParts(d)) if (parte.type !== "literal") p[parte.type] = parte.value;
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}-03:00`;
}

function ehViolacaoUnicidade(e: unknown): boolean {
  return /unique/i.test(String((e as Error)?.message ?? e));
}

function hojeLocal(): string {
  return nowLocal().slice(0, 10);
}

export type EntradaEmissao = {
  companyId: number;
  userId: number;
  /** Token gerado na renderização do formulário (idempotência). */
  idempotencyKey: string;
  sourceType: "manual" | "reservation";
  sourceId?: number | null;
  serviceConfigId: number;
  /** Tomador já cadastrado (da empresa) ou dados novos/manuais. */
  takerId?: number | null;
  taker?: DadosTomador | null;
  amountCents: number;
  competenceDate: string;
  description?: string | null;
  /** Deduções informadas na emissão (base = valor do serviço − deduções). */
  deductionsCents?: number;
  /** Revisões do usuário sobre o serviço fiscal configurado. */
  serviceCode?: string | null;
  issRate?: string | number | null;
  withholdingIndicator?: string | null;
  /** Confirma emissão adicional mesmo com NFS-e já autorizada para a reserva. */
  permitirAdicional?: boolean;
};

export type ResultadoEmissao =
  | {
      ok: true;
      situacao: "autorizada";
      dpsId: number;
      nfseId: number;
      accessKey: string;
      number: string;
      protocol: string;
    }
  | { ok: true; situacao: "processando"; dpsId: number; message: string }
  | { ok: false; situacao: "rejeitada" | "bloqueada"; erro: string; dpsId?: number; code?: string };

function resultadoExistente(dps: any): ResultadoEmissao | null {
  if (dps.status === "autorizada" || dps.status === "cancelada") {
    return {
      ok: true,
      situacao: "autorizada",
      dpsId: dps.id,
      nfseId: 0,
      accessKey: "",
      number: "",
      protocol: dps.protocol ?? "",
    };
  }
  if (dps.status === "processando" || dps.status === "enviando") {
    return {
      ok: true,
      situacao: "processando",
      dpsId: dps.id,
      message:
        "Esta emissão já foi enviada e aguarda confirmação oficial. Consulte a DPS antes de tentar novamente — não envie outra.",
    };
  }
  return null;
}

/** Emissão completa: valida, gera DPS, assina, envia e interpreta a resposta. */
export async function emitirNfse(entrada: EntradaEmissao, deps?: Deps): Promise<ResultadoEmissao> {
  const { companyId, userId } = entrada;
  if (!/^[A-Za-z0-9_.:-]{8,120}$/.test(entrada.idempotencyKey)) {
    return { ok: false, situacao: "bloqueada", erro: "Sessão inválida para emissão. Atualize a página e tente novamente." };
  }
  if (!Number.isFinite(entrada.amountCents) || entrada.amountCents <= 0) {
    return { ok: false, situacao: "bloqueada", erro: "Informe um valor de serviço maior que zero." };
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(entrada.competenceDate)) {
    return { ok: false, situacao: "bloqueada", erro: "Informe a data de competência (AAAA-MM-DD)." };
  }

  // Reenvio do MESMO formulário: devolve o que já existe, sem novo envio.
  const existente = await one<any>(
    `SELECT * FROM fiscal_dps WHERE company_id = ? AND idempotency_key = ?`,
    [companyId, entrada.idempotencyKey],
  );
  if (existente) {
    const r = resultadoExistente(existente);
    if (r) {
      if (r.ok && r.situacao === "autorizada") {
        const nfse = await one<any>(
          `SELECT id, access_key, number, protocol FROM fiscal_nfse WHERE company_id = ? AND dps_id = ?`,
          [companyId, existente.id],
        );
        if (nfse) return { ...r, nfseId: nfse.id, accessKey: nfse.access_key, number: nfse.number, protocol: nfse.protocol };
      }
      return r;
    }
    return {
      ok: false,
      situacao: "rejeitada",
      dpsId: existente.id,
      code: existente.error_code ?? undefined,
      erro: existente.error_message || "Esta emissão já foi processada e não foi autorizada. Use uma nova emissão.",
    };
  }

  const config = await obterConfigFiscal(companyId);
  if (!config) return { ok: false, situacao: "bloqueada", erro: "Cadastre a configuração fiscal da empresa antes de emitir." };
  if (!config.emission_enabled) {
    return { ok: false, situacao: "bloqueada", erro: "A emissão de NFS-e está desativada em Configurações fiscais." };
  }
  const servico = await obterServicoFiscal(companyId, entrada.serviceConfigId);
  if (!servico || !servico.active) {
    return { ok: false, situacao: "bloqueada", erro: "Serviço fiscal selecionado não encontrado ou inativo." };
  }
  if (!servico.description?.trim()) {
    return { ok: false, situacao: "bloqueada", erro: "Serviço fiscal sem descrição configurada." };
  }
  const regimeEmpresa = String(config.tax_regime ?? "").trim().toUpperCase();
  if (regimeEmpresa === "MEI" || regimeEmpresa === "SIMPLES_NACIONAL") {
    return {
      ok: false,
      situacao: "bloqueada",
      erro:
        "A emissão para MEI/Simples Nacional ainda não está habilitada nesta versão (totTrib usa o percentual do Simples). " +
        "Use uma empresa do regime não optante ou fale com o suporte.",
    };
  }
  const serviceCodeInformado = String(entrada.serviceCode ?? "").trim();
  if (serviceCodeInformado && !/^\d{6}$/.test(serviceCodeInformado)) {
    return { ok: false, situacao: "bloqueada", erro: "Código de serviço (tributação nacional) deve ter 6 dígitos." };
  }
  const taxaBruta = entrada.issRate === undefined || entrada.issRate === null ? "" : String(entrada.issRate).trim();
  const taxaInformada = taxaBruta ? Number(taxaBruta.replace(",", ".")) : NaN;
  if (taxaBruta && (!Number.isFinite(taxaInformada) || taxaInformada < 0 || taxaInformada > 100)) {
    return { ok: false, situacao: "bloqueada", erro: "Alíquota de ISS deve estar entre 0 e 100." };
  }
  const retencao = entrada.withholdingIndicator === "sim" || entrada.withholdingIndicator === "nao"
    ? entrada.withholdingIndicator
    : String(servico.withholding_indicator === "sim" ? "sim" : "nao");
  const servicoEfetivo = {
    ...servico,
    service_code: serviceCodeInformado || servico.service_code,
    iss_rate: Number.isFinite(taxaInformada) ? taxaInformada : Number(servico.iss_rate ?? 0),
    withholding_indicator: retencao,
  };
  const servicoOk = validarServicoParaEmissao(servicoEfetivo);
  if (!servicoOk.ok) return { ok: false, situacao: "bloqueada", erro: servicoOk.erro };
  const deductionsCents = Math.max(0, Math.round(Number(entrada.deductionsCents ?? 0) || 0));
  if (deductionsCents > entrada.amountCents) {
    return { ok: false, situacao: "bloqueada", erro: "As deduções não podem ser maiores que o valor do serviço." };
  }
  const valores = calcularValoresFiscais({
    amountCents: entrada.amountCents,
    deductionsCents,
    issRate: servicoEfetivo.iss_rate,
    issqnTaxation: servicoEfetivo.issqn_taxation,
  });

  let tomador: any | null = null;
  if (entrada.takerId) {
    tomador = await obterTomadorFiscal(companyId, entrada.takerId);
    if (!tomador) return { ok: false, situacao: "bloqueada", erro: "Tomador não encontrado." };
  } else if (entrada.taker) {
    const salvo = await salvarTomadorFiscal(companyId, entrada.taker);
    if (!salvo.ok) return { ok: false, situacao: "bloqueada", erro: salvo.erro };
    tomador = salvo.tomador;
  }
  if (!tomador) {
    return { ok: false, situacao: "bloqueada", erro: "Informe o tomador do serviço (CPF/CNPJ e endereço)." };
  }
  if (entrada.sourceType === "reservation" && entrada.sourceId) {
    const reserva = await one<any>(
      `SELECT id FROM reservations WHERE id = ? AND company_id = ?`,
      [entrada.sourceId, companyId],
    );
    if (!reserva) return { ok: false, situacao: "bloqueada", erro: "Reserva de origem não encontrada." };
    // Emissão em andamento para a mesma reserva: bloqueia para não duplicar
    // acidentalmente por clique repetido ou falha de comunicação.
    const pendente = await one<any>(
      `SELECT d.id, d.status FROM fiscal_dps d
        WHERE d.company_id = ? AND d.source_type = 'reservation' AND d.source_id = ?
          AND d.status IN ('enviando','processando')
        LIMIT 1`,
      [companyId, entrada.sourceId],
    );
    if (pendente) {
      return {
        ok: false,
        situacao: "bloqueada",
        dpsId: pendente.id,
        erro: "Esta reserva já tem uma emissão aguardando confirmação. Consulte a DPS antes de emitir outra.",
      };
    }
    // Já existe NFS-e autorizada: exige confirmação expressa para emissão
    // adicional (parcial ou complementar), sem bloquear situações legítimas.
    if (!entrada.permitirAdicional) {
      const autorizada = await one<any>(
        `SELECT n.id, n.number FROM fiscal_nfse n
           JOIN fiscal_dps d ON d.id = n.dps_id AND d.company_id = n.company_id
          WHERE n.company_id = ? AND d.source_type = 'reservation' AND d.source_id = ?
            AND n.status = 'autorizada'
          LIMIT 1`,
        [companyId, entrada.sourceId],
      );
      if (autorizada) {
        return {
          ok: false,
          situacao: "bloqueada",
          dpsId: autorizada.id,
          erro: `Esta reserva já possui NFS-e autorizada${autorizada.number ? ` (nº ${autorizada.number})` : ""}. Confirme a emissão adicional para prosseguir.`,
        };
      }
    }
  }

  let material: Awaited<ReturnType<typeof obterMaterialAssinatura>>;
  try {
    material = await obterMaterialAssinatura(companyId);
  } catch (e) {
    return {
      ok: false,
      situacao: "bloqueada",
      erro: e instanceof ErroCertificado ? e.message : "Certificado digital indisponível para assinatura.",
    };
  }

  // Número e Id da DPS: reserva atômica do contador.
  let numero: number;
  try {
    numero = await alocarNumeroDps(companyId);
  } catch (e) {
    return { ok: false, situacao: "bloqueada", erro: e instanceof Error ? e.message : "Falha ao numerar a DPS." };
  }
  const series = String(config.dps_series || "1");
  const dpsIdentifier = montarDpsId({
    municipalityIbge: config.municipality_ibge,
    docType: "CNPJ",
    doc: config.cnpj,
    series,
    number: numero,
  });

  const ambiente = config.environment === "producao" ? "producao" : "homologacao";
  const issueAt = agoraBrasilIso();
  const descricao = (entrada.description ?? "").trim() || servico.description;
  const competencia = entrada.competenceDate;

  // Insere a DPS como "enviando" ANTES da chamada externa. O índice único de
  // idempotência garante que duas requisições simultâneas não criem duas DPS.
  let dpsRowId: number;
  try {
    const res = await run(
      `INSERT INTO fiscal_dps
         (company_id, dps_id, environment, series, number, status, idempotency_key,
          source_type, source_id, taker_id, service_config_id, competence_date, issue_at,
          amount_cents, description, service_code, municipal_tax_code, iss_rate, incidence_ibge,
          withholding, tax_regime, deductions_cents, tax_base_cents, iss_amount_cents,
          taker_doc_type, taker_doc, taker_name, created_by)
       VALUES (?,?,?,?,?,'enviando',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        companyId, dpsIdentifier, ambiente, series, numero, entrada.idempotencyKey,
        entrada.sourceType, entrada.sourceId ?? null, tomador.id, servico.id, competencia, issueAt,
        entrada.amountCents, descricao, servicoEfetivo.service_code, servicoEfetivo.municipal_tax_code ?? "",
        servicoEfetivo.iss_rate ?? 0, servicoEfetivo.incidence_municipality_ibge ?? "", servicoEfetivo.withholding_indicator ?? "nao",
        config.tax_regime ?? "", valores.deductionsCents, valores.baseCents, valores.issAmountCents,
        tomador.doc_type, tomador.doc, tomador.name, userId,
      ],
    );
    dpsRowId = Number((res as any)?.meta?.last_row_id ?? 0);
    if (!dpsRowId) throw new Error("DPS não gravada");
  } catch (e) {
    if (ehViolacaoUnicidade(e)) {
      const concorrente = await one<any>(
        `SELECT * FROM fiscal_dps WHERE company_id = ? AND idempotency_key = ?`,
        [companyId, entrada.idempotencyKey],
      );
      if (concorrente) {
        const r = resultadoExistente(concorrente);
        if (r) return r;
      }
      return { ok: false, situacao: "bloqueada", erro: "Emissão duplicada detectada. Atualize a página e tente novamente." };
    }
    return { ok: false, situacao: "bloqueada", erro: "Não foi possível registrar a DPS. Nada foi enviado." };
  }

  // XML + assinatura
  let xmlAssinado: string;
  try {
    const { xmlSemAssinatura, infDpsCanonico } = montarDpsXml({
      dpsId: dpsIdentifier,
      environment: ambiente,
      issueAt,
      series,
      number: numero,
      competenceDate: competencia,
      issuer: {
        cnjp: config.cnpj,
        municipalRegistration: config.municipal_registration ?? "",
        name: config.legal_name || config.trade_name || "",
        addressStreet: config.address_street,
        addressNumber: config.address_number,
        addressComplement: config.address_complement ?? "",
        addressDistrict: config.address_district ?? "",
        addressCity: config.address_city,
        addressState: config.address_state,
        addressZip: config.address_zip ?? "",
        municipalityIbge: config.municipality_ibge,
        taxRegime: config.tax_regime,
      },
      taker: {
        docType: tomador.doc_type,
        doc: tomador.doc,
        name: tomador.name,
        email: tomador.email ?? "",
        addressStreet: tomador.address_street ?? "",
        addressNumber: tomador.address_number ?? "",
        addressComplement: tomador.address_complement ?? "",
        addressDistrict: tomador.address_district ?? "",
        addressCity: tomador.address_city ?? "",
        addressState: tomador.address_state ?? "",
        addressZip: tomador.address_zip ?? "",
        municipalityIbge: tomador.municipality_ibge ?? "",
      },
      service: {
        serviceCode: servicoEfetivo.service_code,
        municipalTaxCode: servicoEfetivo.municipal_tax_code ?? "",
        description: descricao,
        nbsCode: servicoEfetivo.nbs_code ?? "",
        incidenceMunicipalityIbge: servicoEfetivo.incidence_municipality_ibge,
        issRate: Number(servicoEfetivo.iss_rate ?? 0),
        withholdingIndicator: servicoEfetivo.withholding_indicator === "sim" ? "sim" : "nao",
        issqnTaxation: String(servicoEfetivo.issqn_taxation || "1"),
        approxTax: {
          fed: Number(servicoEfetivo.approx_tax_fed ?? 0),
          est: Number(servicoEfetivo.approx_tax_est ?? 0),
          mun: Number(servicoEfetivo.approx_tax_mun ?? 0),
        },
        ibscbs: {
          cst: String(servicoEfetivo.ibscbs_cst || ""),
          cClassTrib: String(servicoEfetivo.ibscbs_c_class_trib || ""),
          cIndOp: String(servicoEfetivo.ibscbs_c_ind_op || ""),
          bensMoveis:
            servicoEfetivo.service_code === "990401"
              ? {
                  ncm: String(servicoEfetivo.ibscbs_ncm || ""),
                  descricao: String(servicoEfetivo.ibscbs_ncm_desc || ""),
                  quantidade: Number(servicoEfetivo.ibscbs_ncm_qty || 0),
                }
              : null,
        },
      },
      amountCents: entrada.amountCents,
    });
    xmlAssinado = await assinarXml({
      xmlSemAssinatura,
      elementoCanonico: infDpsCanonico,
      namespace: NFSE_NAMESPACE,
      privateKeyPkcs8: material.privateKeyPkcs8,
      certificateDer: material.certificateDer,
    });
  } catch (e) {
    await atualizarXmlResposta(companyId, dpsRowId, "", "falha", {
      error_code: "ASSINATURA",
      error_message: e instanceof Error ? e.message.slice(0, 300) : "Falha ao assinar a DPS.",
    });
    await registrarEvento(companyId, { dpsId: dpsRowId, type: "dps_assinatura_falha", detail: "Falha ao gerar/assinar a DPS." });
    await registrarOperacaoFiscal(companyId, { userId, operation: "emitir", entity: "fiscal_dps", entityId: dpsRowId, status: "erro", detail: "Falha na assinatura" });
    return { ok: false, situacao: "bloqueada", dpsId: dpsRowId, erro: "Não foi possível assinar a DPS. Nada foi enviado." };
  }

  await run(`UPDATE fiscal_dps SET request_xml = ? WHERE id = ? AND company_id = ?`, [xmlAssinado, dpsRowId, companyId]);
  await registrarEvento(companyId, { dpsId: dpsRowId, type: "dps_gerada", detail: `DPS ${dpsIdentifier} gerada e assinada.` });

  // Envio ao ambiente nacional (mTLS obrigatório pelo transporte)
  let cliente: ClienteNfse;
  try {
    cliente = await novoCliente(companyId, ambiente, deps);
  } catch (e) {
    const msg = e instanceof Error ? e.message : "Integração fiscal não configurada.";
    await atualizarXmlResposta(companyId, dpsRowId, "", "falha", { error_code: "CONFIGURACAO", error_message: msg.slice(0, 300) });
    await registrarEvento(companyId, { dpsId: dpsRowId, type: "envio_bloqueado", detail: "Transporte mTLS não configurado." });
    await registrarOperacaoFiscal(companyId, { userId, operation: "emitir", entity: "fiscal_dps", entityId: dpsRowId, status: "bloqueado", detail: "mTLS não configurado" });
    return { ok: false, situacao: "bloqueada", dpsId: dpsRowId, erro: msg };
  }

  let resposta;
  try {
    resposta = await cliente.enviarDps(xmlAssinado);
  } catch (e) {
    const msg =
      e instanceof ErroTransporteNfse
        ? e.message
        : "Falha ao enviar a DPS ao ambiente nacional. A emissão pode ter sido recebida: consulte a DPS.";
    // Não autorizada: fica em "processando" para consulta posterior (nunca duplica).
    await atualizarXmlResposta(companyId, dpsRowId, "", "processando", { error_code: "TRANSPORTE", error_message: msg.slice(0, 300) });
    await registrarEvento(companyId, { dpsId: dpsRowId, type: "envio_timeout", detail: "Sem resposta conclusiva do ambiente nacional." });
    await registrarOperacaoFiscal(companyId, { userId, operation: "emitir", entity: "fiscal_dps", entityId: dpsRowId, status: "incerto", detail: "Timeout/falha de rede no envio" });
    return { ok: true, situacao: "processando", dpsId: dpsRowId, message: msg };
  }

  const interpretada = interpretarRespostaAutorizacao(resposta);

  if (interpretada.situacao === "autorizada") {
    const final = await finalizarAutorizacao({
      companyId,
      userId,
      dpsRow: (await obterDpsFiscal(companyId, dpsRowId))!,
      accessKey: interpretada.accessKey,
      number: interpretada.number,
      protocol: interpretada.protocol,
      issueAt: interpretada.issueAt ?? issueAt,
      responseXml: interpretada.xml,
      issAmountCents: interpretada.issAmountCents,
      config,
      tomador,
      servico,
    });
    await registrarOperacaoFiscal(companyId, { userId, operation: "emitir", entity: "fiscal_nfse", entityId: final.nfseId, status: "ok", detail: `NFS-e autorizada (${interpretada.accessKey.slice(-8)})` });
    return final;
  }

  if (interpretada.situacao === "rejeitada") {
    await atualizarXmlResposta(companyId, dpsRowId, resposta.body, "rejeitada", {
      error_code: interpretada.code.slice(0, 40),
      error_message: interpretada.message.slice(0, 300),
      protocol: tagProtocolo(resposta.body),
    });
    await registrarEvento(companyId, { dpsId: dpsRowId, type: "rejeicao", detail: `${interpretada.code}: ${interpretada.message}`.slice(0, 500) });
    await registrarOperacaoFiscal(companyId, { userId, operation: "emitir", entity: "fiscal_dps", entityId: dpsRowId, status: "rejeitado", detail: interpretada.code });
    return {
      ok: false,
      situacao: "rejeitada",
      dpsId: dpsRowId,
      code: interpretada.code,
      erro: `Emissão rejeitada pelo ambiente nacional${interpretada.code ? ` (${interpretada.code})` : ""}: ${interpretada.message}`,
    };
  }

  // Resposta sem chave de acesso: NÃO é autorização.
  await atualizarXmlResposta(companyId, dpsRowId, resposta.body, "processando", { error_code: "INDEFINIDA", error_message: interpretada.message.slice(0, 300) });
  await registrarEvento(companyId, { dpsId: dpsRowId, type: "resposta_indefinida", detail: interpretada.message.slice(0, 500) });
  await registrarOperacaoFiscal(companyId, { userId, operation: "emitir", entity: "fiscal_dps", entityId: dpsRowId, status: "incerto", detail: "Resposta sem chave de acesso" });
  return { ok: true, situacao: "processando", dpsId: dpsRowId, message: interpretada.message };
}

function tagProtocolo(xml: string): string | null {
  const m = /<(?:\w+:)?(?:nProt|protocolo|Protocolo)>\s*([^<]+)\s*<\//i.exec(xml ?? "");
  return m ? m[1].trim().slice(0, 80) : null;
}

/**
 * Efetiva a autorização: só quem vencer o UPDATE condicional da DPS grava a
 * NFS-e. Idempotente por chave de acesso e por dps_id.
 */
async function finalizarAutorizacao(input: {
  companyId: number;
  userId: number;
  dpsRow: any;
  accessKey: string;
  number: string;
  protocol: string;
  issueAt: string;
  responseXml: string;
  issAmountCents: number | null;
  config: any;
  tomador: any;
  servico: any;
}): Promise<Extract<ResultadoEmissao, { ok: true; situacao: "autorizada" }>> {
  const { companyId, userId, dpsRow } = input;
  const existente = await one<any>(
    `SELECT n.* FROM fiscal_nfse n
      WHERE n.company_id = ? AND (n.dps_id = ? OR n.access_key = ?)`,
    [companyId, dpsRow.id, input.accessKey],
  );
  let nfse = existente;
  if (!nfse) {
    const upd = await run(
      `UPDATE fiscal_dps SET status = 'autorizada', response_xml = ?, protocol = ?,
              error_code = NULL, error_message = NULL, updated_at = datetime('now','localtime')
        WHERE id = ? AND company_id = ? AND status IN ('enviando','processando')`,
      [input.responseXml, input.protocol, dpsRow.id, companyId],
    );
    if (Number((upd as any)?.meta?.changes ?? 0) !== 1) {
      const ja = await one<any>(`SELECT * FROM fiscal_nfse WHERE company_id = ? AND dps_id = ?`, [companyId, dpsRow.id]);
      if (ja) nfse = ja;
    } else {
      const baseFallback = Number(dpsRow.tax_base_cents ?? dpsRow.amount_cents ?? 0);
      const issFallback = Number(dpsRow.iss_amount_cents ?? 0) || Math.round((baseFallback * Number(dpsRow.iss_rate ?? 0)) / 100);
      const issCents = input.issAmountCents ?? issFallback;
      const nfseId = await insertNfse(companyId, {
        dpsId: dpsRow.id,
        accessKey: input.accessKey,
        number: input.number,
        protocol: input.protocol,
        issueAt: input.issueAt,
        competenceDate: dpsRow.competence_date,
        takerName: dpsRow.taker_name,
        takerDoc: dpsRow.taker_doc,
        amountCents: dpsRow.amount_cents,
        issAmountCents: issCents,
        reservationId: dpsRow.source_type === "reservation" ? dpsRow.source_id : null,
      });
      nfse = await one<any>(`SELECT * FROM fiscal_nfse WHERE id = ? AND company_id = ?`, [nfseId, companyId]);
      if (!nfse) throw new Error("NFS-e não gravada.");
      await anexarDocumentos(companyId, userId, nfse, dpsRow, input.config, input.servico, input.responseXml);
      await registrarEvento(companyId, {
        dpsId: dpsRow.id,
        nfseId: nfseId,
        type: "autorizacao",
        protocol: input.protocol,
        detail: `NFS-e ${input.number || "(sem número)"} autorizada.`,
      });
    }
  }
  if (!nfse) throw new Error("NFS-e não encontrada após autorização.");
  return {
    ok: true,
    situacao: "autorizada",
    dpsId: dpsRow.id,
    nfseId: nfse.id,
    accessKey: nfse.access_key,
    number: nfse.number,
    protocol: nfse.protocol,
  };
}

async function insertNfse(companyId: number, d: {
  dpsId: number; accessKey: string; number: string; protocol: string; issueAt: string;
  competenceDate: string; takerName: string; takerDoc: string; amountCents: number; issAmountCents: number;
  reservationId?: number | null;
}): Promise<number> {
  const res = await run(
    `INSERT INTO fiscal_nfse
       (company_id, dps_id, access_key, number, protocol, issue_at, competence_date,
        taker_name, taker_doc, amount_cents, iss_amount_cents, status, reservation_id)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,'autorizada',?)`,
    [companyId, d.dpsId, d.accessKey, d.number, d.protocol, d.issueAt, d.competenceDate, d.takerName, d.takerDoc, d.amountCents, d.issAmountCents, d.reservationId ?? null],
  );
  return Number((res as any)?.meta?.last_row_id ?? 0);
}

async function anexarDocumentos(
  companyId: number,
  userId: number,
  nfse: any,
  dps: any,
  config: any,
  servico: any,
  nfseXml: string,
): Promise<void> {
  const xmlBytes = new TextEncoder().encode(dps.request_xml ?? "");
  const pdfBytes = gerarDanfsePdf({
    nfseXml,
    accessKey: nfse.access_key,
    number: nfse.number,
    protocol: nfse.protocol,
    issueAt: nfse.issue_at,
    competenceDate: nfse.competence_date,
    issuerName: config?.legal_name || config?.trade_name || "",
    issuerCnpj: config?.cnpj ?? "",
    takerName: nfse.taker_name,
    takerDoc: nfse.taker_doc,
    serviceDescription: dps.description,
    serviceCode: dps.service_code,
    amountCents: nfse.amount_cents,
    issRate: Number(dps.iss_rate ?? servico?.iss_rate ?? 0),
    issAmountCents: nfse.iss_amount_cents,
    status: nfse.status,
  });
  const xmlFile = await salvarArquivoFiscal({
    companyId, userId, nfseId: nfse.id, dpsId: dps.id, kind: "xml",
    mime: "application/xml", bytes: xmlBytes,
  });
  const pdfFile = await salvarArquivoFiscal({
    companyId, userId, nfseId: nfse.id, dpsId: dps.id, kind: "danfse",
    mime: "application/pdf", bytes: pdfBytes,
  });
  await run(
    `UPDATE fiscal_nfse SET xml_file_id = ?, danfse_file_id = ?, updated_at = datetime('now','localtime') WHERE id = ? AND company_id = ?`,
    [xmlFile.fileId, pdfFile.fileId, nfse.id, companyId],
  );
  nfse.xml_file_id = xmlFile.fileId;
  nfse.danfse_file_id = pdfFile.fileId;
}

/* ------------------------------ consultas ------------------------------ */

export type ResultadoConsulta =
  | { ok: true; mensagem: string }
  | { ok: false; erro: string };

/** Consulta a DPS no ambiente nacional (recupera timeout sem duplicar). */
export async function consultarDps(input: { companyId: number; userId: number; dpsId: number }, deps?: Deps): Promise<ResultadoConsulta> {
  const dps = await obterDpsFiscal(input.companyId, input.dpsId);
  if (!dps) return { ok: false, erro: "DPS não encontrada." };
  if (dps.status === "autorizada") {
    return { ok: true, mensagem: "Esta DPS já está autorizada." };
  }
  if (dps.status === "rejeitada" || dps.status === "falha") {
    return { ok: false, erro: "Esta DPS foi encerrada sem autorização. Emita uma nova DPS." };
  }
  const config = await obterConfigFiscal(input.companyId);
  if (!config) return { ok: false, erro: "Configuração fiscal não encontrada." };

  let cliente: ClienteNfse;
  try {
    cliente = await novoCliente(input.companyId, dps.environment, deps);
  } catch (e) {
    return { ok: false, erro: e instanceof Error ? e.message : "Integração fiscal não configurada." };
  }
  let resp;
  try {
    // GET /dps/{id} da SEFIN exige os 42 dígitos, sem o prefixo "DPS" (senão E2400).
    resp = await cliente.consultarDps(String(dps.dps_id).replace(/^DPS/i, ""));
  } catch (e) {
    return { ok: false, erro: e instanceof Error ? e.message : "Falha ao consultar a DPS." };
  }
  const situacao = interpretarRespostaDps(resp);
  await registrarEvento(input.companyId, { dpsId: dps.id, type: "consulta_dps", detail: `Situação: ${situacao.situacao}` });
  await registrarOperacaoFiscal(input.companyId, { userId: input.userId, operation: "consultar_dps", entity: "fiscal_dps", entityId: dps.id, status: situacao.situacao });

  if (situacao.situacao === "autorizada") {
    // Confirma os dados da NFS-e na consulta por chave antes de gravar.
    let consulta;
    try {
      consulta = await cliente.consultarNfse(situacao.accessKey);
    } catch (e) {
      return { ok: false, erro: "A DPS tem NFS-e gerada, mas a consulta da nota falhou. Tente novamente." };
    }
    const interp = interpretarRespostaConsultaNfse(consulta);
    if (interp.status === "indefinida") {
      await atualizarXmlResposta(input.companyId, dps.id, resp.body, "processando", { error_code: "CONSULTA", error_message: interp.message.slice(0, 300) });
      return { ok: false, erro: interp.message };
    }
    const tomador = await one<any>(`SELECT * FROM fiscal_takers WHERE id = ? AND company_id = ?`, [dps.taker_id, input.companyId]);
    const servico = await obterServicoFiscal(input.companyId, dps.service_config_id);
    await finalizarAutorizacao({
      companyId: input.companyId,
      userId: input.userId,
      dpsRow: dps,
      accessKey: situacao.accessKey,
      number: extrairTag(consulta.body, ["nNFSe", "numero"]) ?? "",
      protocol: extrairTag(consulta.body, ["nDFSe", "nProt", "protocolo"]) ?? dps.protocol ?? "",
      issueAt: extrairTag(consulta.body, ["dhProc", "dhEmi"]) ?? dps.issue_at,
      responseXml: consulta.body || resp.body,
      issAmountCents: null,
      config,
      tomador,
      servico,
    });
    return { ok: true, mensagem: "Consulta confirmou a autorização da NFS-e. Documentos disponíveis para download." };
  }
  if (situacao.situacao === "nao_gerada") {
    await atualizarXmlResposta(input.companyId, dps.id, resp.body, "falha", {
      error_code: "DPS_NAO_GERADA",
      error_message: "O ambiente nacional informou que a DPS não gerou NFS-e.",
    });
    return { ok: false, erro: "O ambiente nacional informou que esta DPS não gerou NFS-e. Você pode emitir novamente." };
  }
  await atualizarXmlResposta(input.companyId, dps.id, resp.body, "processando", { error_code: "CONSULTA_INDEFINIDA", error_message: situacao.message.slice(0, 300) });
  return { ok: false, erro: situacao.message };
}

function extrairTag(xml: string, nomes: string[]): string | null {
  for (const n of nomes) {
    const m = new RegExp(`<(?:\\w+:)?${n}>\\s*([^<]+)\\s*</(?:\\w+:)?${n}>`, "i").exec(xml ?? "");
    if (m) return m[1].trim();
  }
  return null;
}

/** Consulta a situação da NFS-e pela chave de acesso. */
export async function consultarNfse(input: { companyId: number; userId: number; nfseId: number }, deps?: Deps): Promise<ResultadoConsulta> {
  const nfse = await obterNotaFiscal(input.companyId, input.nfseId);
  if (!nfse) return { ok: false, erro: "Nota fiscal não encontrada." };
  let cliente: ClienteNfse;
  try {
    cliente = await novoCliente(input.companyId, nfse.environment, deps);
  } catch (e) {
    return { ok: false, erro: e instanceof Error ? e.message : "Integração fiscal não configurada." };
  }
  let resp;
  try {
    resp = await cliente.consultarNfse(nfse.access_key);
  } catch (e) {
    return { ok: false, erro: e instanceof Error ? e.message : "Falha ao consultar a NFS-e." };
  }
  const interp = interpretarRespostaConsultaNfse(resp);
  await registrarEvento(input.companyId, { dpsId: nfse.dps_id, nfseId: nfse.id, type: "consulta_nfse", detail: `Situação: ${interp.status}` });
  await registrarOperacaoFiscal(input.companyId, { userId: input.userId, operation: "consultar", entity: "fiscal_nfse", entityId: nfse.id, status: interp.status });
  if (interp.status === "indefinida") return { ok: false, erro: interp.message };
  if (interp.status === "cancelada" && nfse.status !== "cancelada") {
    await run(
      `UPDATE fiscal_nfse SET status = 'cancelada', cancelled_at = COALESCE(cancelled_at, datetime('now','localtime')),
              cancellation_reason = COALESCE(cancellation_reason, 'Cancelamento confirmado na consulta oficial'),
              updated_at = datetime('now','localtime')
        WHERE id = ? AND company_id = ?`,
      [nfse.id, input.companyId],
    );
    await run(`UPDATE fiscal_dps SET status = 'cancelada', updated_at = datetime('now','localtime') WHERE id = ? AND company_id = ?`, [nfse.dps_id, input.companyId]);
    return { ok: true, mensagem: "A consulta confirmou o cancelamento da NFS-e." };
  }
  return { ok: true, mensagem: `Situação oficial: ${interp.message}` };
}

/* ------------------------------ cancelamento ------------------------------ */

export async function cancelarNfse(input: {
  companyId: number;
  userId: number;
  nfseId: number;
  cMotivo: string;
  xMotivo: string;
}, deps?: Deps): Promise<ResultadoConsulta> {
  const motivo = input.cMotivo === "1" || input.cMotivo === "2" || input.cMotivo === "9" ? input.cMotivo : null;
  const justificativa = input.xMotivo.trim();
  if (!motivo) return { ok: false, erro: "Selecione um motivo de cancelamento permitido (1, 2 ou 9)." };
  if (justificativa.length < 5) return { ok: false, erro: "Informe a justificativa do cancelamento (mínimo 5 caracteres)." };
  if (justificativa.length > 255) return { ok: false, erro: "Justificativa longa demais (máximo 255 caracteres)." };

  const nfse = await obterNotaFiscal(input.companyId, input.nfseId);
  if (!nfse) return { ok: false, erro: "Nota fiscal não encontrada." };
  if (nfse.status !== "autorizada") return { ok: false, erro: "Somente NFS-e autorizada pode ser cancelada." };

  let material;
  try {
    material = await obterMaterialAssinatura(input.companyId);
  } catch (e) {
    return { ok: false, erro: e instanceof ErroCertificado ? e.message : "Certificado digital indisponível." };
  }
  const issueAt = agoraBrasilIso();
  const eventId = `PRE${nfse.access_key}101101`;
  let xmlEvento: string;
  try {
    const { xmlSemAssinatura, infEventoCanonico } = montarPedidoCancelamentoXml({
      accessKey: nfse.access_key,
      eventId,
      cMotivo: motivo,
      xMotivo: justificativa,
      issueAt,
      environment: nfse.environment === "producao" ? "producao" : "homologacao",
    });
    xmlEvento = await assinarXml({
      xmlSemAssinatura,
      elementoCanonico: infEventoCanonico,
      namespace: NFSE_NAMESPACE,
      privateKeyPkcs8: material.privateKeyPkcs8,
      certificateDer: material.certificateDer,
    });
  } catch (e) {
    return { ok: false, erro: "Não foi possível assinar o pedido de cancelamento." };
  }

  let cliente: ClienteNfse;
  try {
    cliente = await novoCliente(input.companyId, nfse.environment, deps);
  } catch (e) {
    return { ok: false, erro: e instanceof Error ? e.message : "Integração fiscal não configurada." };
  }
  let resp;
  try {
    resp = await cliente.enviarEvento(nfse.access_key, xmlEvento);
  } catch (e) {
    await registrarEvento(input.companyId, { dpsId: nfse.dps_id, nfseId: nfse.id, type: "cancelamento_timeout", detail: "Sem resposta conclusiva do ambiente nacional; nota NÃO marcada como cancelada." });
    await registrarOperacaoFiscal(input.companyId, { userId: input.userId, operation: "cancelar", entity: "fiscal_nfse", entityId: nfse.id, status: "incerto", detail: "Timeout no envio do evento" });
    return { ok: false, erro: "Tempo esgotado ao enviar o cancelamento. A nota continua ativa até confirmação oficial; consulte a NFS-e." };
  }
  const resultado = interpretarRespostaEvento(resp);
  if (!resultado.ok) {
    await registrarEvento(input.companyId, { dpsId: nfse.dps_id, nfseId: nfse.id, type: "cancelamento_rejeitado", detail: `${resultado.code}: ${resultado.message}`.slice(0, 500) });
    await registrarOperacaoFiscal(input.companyId, { userId: input.userId, operation: "cancelar", entity: "fiscal_nfse", entityId: nfse.id, status: "rejeitado", detail: resultado.code });
    return { ok: false, erro: `Cancelamento recusado pelo ambiente nacional${resultado.code ? ` (${resultado.code})` : ""}: ${resultado.message}` };
  }

  await run(
    `UPDATE fiscal_nfse SET status = 'cancelada', cancelled_at = datetime('now','localtime'),
            cancellation_reason = ?, cancellation_code = ?, updated_at = datetime('now','localtime')
      WHERE id = ? AND company_id = ? AND status = 'autorizada'`,
    [justificativa, motivo, nfse.id, input.companyId],
  );
  await run(`UPDATE fiscal_dps SET status = 'cancelada', updated_at = datetime('now','localtime') WHERE id = ? AND company_id = ?`, [nfse.dps_id, input.companyId]);
  // Regera o DANFSe marcado como cancelado e guarda o XML do evento.
  try {
    const config = await obterConfigFiscal(input.companyId);
    const dpsNfse = await one<any>(
      `SELECT response_xml FROM fiscal_dps WHERE id = ? AND company_id = ?`,
      [nfse.dps_id, input.companyId],
    );
    const pdf = gerarDanfsePdf({
      nfseXml: dpsNfse?.response_xml ?? "",
      accessKey: nfse.access_key,
      number: nfse.number,
      protocol: nfse.protocol,
      issueAt: nfse.issue_at,
      competenceDate: nfse.competence_date,
      issuerName: config?.legal_name || config?.trade_name || "",
      issuerCnpj: config?.cnpj ?? "",
      takerName: nfse.taker_name,
      takerDoc: nfse.taker_doc,
      serviceDescription: nfse.description,
      serviceCode: nfse.service_code,
      amountCents: nfse.amount_cents,
      issRate: Number(nfse.iss_rate ?? 0),
      issAmountCents: nfse.iss_amount_cents,
      status: "cancelada",
      cancellationReason: justificativa,
    });
    const pdfFile = await salvarArquivoFiscal({ companyId: input.companyId, userId: input.userId, nfseId: nfse.id, dpsId: nfse.dps_id, kind: "danfse", mime: "application/pdf", bytes: pdf });
    await run(`UPDATE fiscal_nfse SET danfse_file_id = ?, updated_at = datetime('now','localtime') WHERE id = ? AND company_id = ?`, [pdfFile.fileId, nfse.id, input.companyId]);
    await salvarArquivoFiscal({ companyId: input.companyId, userId: input.userId, nfseId: nfse.id, dpsId: nfse.dps_id, kind: "evento", mime: "application/xml", bytes: new TextEncoder().encode(xmlEvento) });
  } catch {
    // documentos são complementares; o cancelamento oficial já foi confirmado
  }
  await registrarEvento(input.companyId, { dpsId: nfse.dps_id, nfseId: nfse.id, type: "cancelamento", protocol: resultado.protocol, detail: `Cancelamento confirmado. Motivo ${motivo}.` });
  await registrarOperacaoFiscal(input.companyId, { userId: input.userId, operation: "cancelar", entity: "fiscal_nfse", entityId: nfse.id, status: "ok", detail: `Motivo ${motivo}` });
  return { ok: true, mensagem: "Cancelamento confirmado pelo ambiente nacional." };
}

/** Dados para os selects de emissão (serviços ativos e reservas da empresa). */
export async function opcoesEmissao(companyId: number) {
  const [servicos, tomadores] = await Promise.all([
    listarServicosFiscais(companyId),
    import("./db").then((m) => m.listarTomadoresFiscais(companyId)),
  ]);
  return { servicos, tomadores };
}

export async function historicoNotas(companyId: number) {
  return await listarNotasFiscais(companyId, 200);
}

export { resultadoExistente };
