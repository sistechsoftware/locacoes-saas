"use server";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { requireModuleEdit } from "@/lib/auth";
import { logAction } from "@/lib/audit";
import { money, parseMoney, valorValido } from "@/lib/format";
import {
  alternarServicoFiscal,
  salvarConfigFiscal,
  salvarServicoFiscal,
} from "@/lib/fiscal/db";
import {
  removerCertificadoAtivo,
  salvarCertificado,
} from "@/lib/fiscal/certificado";
import { cancelarNfse, consultarDps, consultarNfse, emitirNfse } from "@/lib/fiscal/service";

/**
 * Server actions do módulo Fiscal. Toda action exige escrita no módulo
 * "fiscal" (owner/admin) e usa SEMPRE o company_id da sessão. Nenhuma senha,
 * certificado, chave privada ou token aparece em log ou URL.
 */

function voltar(aba: string, extra: Record<string, string> = {}): never {
  const params = new URLSearchParams({ aba });
  for (const [k, v] of Object.entries(extra)) if (v) params.set(k, v);
  redirect(`/fiscal?${params}`);
}

function texto(fd: FormData, nome: string): string {
  return String(fd.get(nome) ?? "").trim();
}

export async function salvarConfiguracaoFiscalAction(fd: FormData) {
  const { user } = await requireModuleEdit("fiscal");
  const r = await salvarConfigFiscal(user.company_id, {
    legalName: texto(fd, "legal_name"),
    tradeName: texto(fd, "trade_name"),
    cnpj: texto(fd, "cnpj"),
    municipalRegistration: texto(fd, "municipal_registration"),
    addressStreet: texto(fd, "address_street"),
    addressNumber: texto(fd, "address_number"),
    addressComplement: texto(fd, "address_complement"),
    addressDistrict: texto(fd, "address_district"),
    addressCity: texto(fd, "address_city"),
    addressState: texto(fd, "address_state"),
    addressZip: texto(fd, "address_zip"),
    municipalityIbge: texto(fd, "municipality_ibge"),
    taxRegime: texto(fd, "tax_regime"),
    taxFramework: texto(fd, "tax_framework"),
    environment: texto(fd, "environment"),
    dpsSeries: texto(fd, "dps_series"),
    emissionEnabled: fd.get("emission_enabled") === "1",
  });
  if (!r.ok) voltar("config", { erro: r.erro });
  await logAction(user, "editar", "fiscal_config", user.company_id, `${user.name} atualizou a configuração fiscal da empresa`);
  revalidatePath("/fiscal");
  voltar("config", { ok: "Configuração fiscal salva." });
}

export async function salvarServicoFiscalAction(fd: FormData) {
  const { user } = await requireModuleEdit("fiscal");
  const id = Number(fd.get("id")) || null;
  const r = await salvarServicoFiscal(user.company_id, id, {
    name: texto(fd, "name"),
    serviceCode: texto(fd, "service_code"),
    description: texto(fd, "description"),
    municipalTaxCode: texto(fd, "municipal_tax_code"),
    issRate: texto(fd, "iss_rate"),
    incidenceMunicipalityIbge: texto(fd, "incidence_municipality_ibge"),
    withholdingIndicator: texto(fd, "withholding_indicator"),
    nbsCode: texto(fd, "nbs_code"),
    issqnTaxation: texto(fd, "issqn_taxation") || "1",
    ibscbsCst: texto(fd, "ibscbs_cst"),
    ibscbsCClassTrib: texto(fd, "ibscbs_c_class_trib"),
    ibscbsCIndOp: texto(fd, "ibscbs_c_ind_op"),
    ibscbsNcm: texto(fd, "ibscbs_ncm"),
    ibscbsNcmDesc: texto(fd, "ibscbs_ncm_desc"),
    ibscbsNcmQty: texto(fd, "ibscbs_ncm_qty"),
    approxTaxFed: texto(fd, "approx_tax_fed"),
    approxTaxEst: texto(fd, "approx_tax_est"),
    approxTaxMun: texto(fd, "approx_tax_mun"),
  });
  if (!r.ok) voltar("config", { erro: r.erro });
  await logAction(user, id ? "editar" : "criar", "fiscal_service", r.id, `${user.name} ${id ? "atualizou" : "criou"} o serviço fiscal #${r.id}`);
  revalidatePath("/fiscal");
  voltar("config", { ok: id ? "Serviço fiscal atualizado." : "Serviço fiscal cadastrado." });
}

export async function alternarServicoFiscalAction(fd: FormData) {
  const { user } = await requireModuleEdit("fiscal");
  const id = Number(fd.get("id"));
  const ativo = texto(fd, "ativo") === "1";
  const ok = await alternarServicoFiscal(user.company_id, id, ativo);
  if (!ok) voltar("config", { erro: "Serviço fiscal não encontrado." });
  await logAction(user, ativo ? "reativar" : "desativar", "fiscal_service", id, `${user.name} ${ativo ? "reativou" : "desativou"} o serviço fiscal #${id}`);
  revalidatePath("/fiscal");
  voltar("config", { ok: ativo ? "Serviço reativado." : "Serviço desativado." });
}

export async function salvarCertificadoAction(fd: FormData) {
  const { user } = await requireModuleEdit("fiscal");
  const arquivo = fd.get("certificado");
  const senha = String(fd.get("senha") ?? "");
  if (!(arquivo instanceof File) || arquivo.size === 0) {
    voltar("config", { erro: "Selecione o arquivo do certificado A1 (.pfx/.p12 ou PEM)." });
  }
  if (arquivo.size > 512 * 1024) {
    voltar("config", { erro: "Arquivo de certificado grande demais (limite 512 KB)." });
  }
  const bytes = new Uint8Array(await arquivo.arrayBuffer());
  const r = await salvarCertificado({
    companyId: user.company_id,
    userId: user.id,
    arquivo: bytes,
    senha,
    label: texto(fd, "label"),
  });
  if (!r.ok) voltar("config", { erro: r.erro });
  // Auditoria sem material sensível: só o rótulo e a validade.
  await logAction(user, "criar", "fiscal_certificado", r.certificado.id, `${user.name} cadastrou o certificado A1 (${r.certificado.subjectCn || "sem CN"})`, {
    valido_ate: r.certificado.validUntil,
  });
  revalidatePath("/fiscal");
  voltar("config", { ok: `Certificado A1 cadastrado. Válido até ${r.certificado.validUntil.slice(0, 10)}.` });
}

export async function removerCertificadoAction(fd: FormData) {
  const { user } = await requireModuleEdit("fiscal");
  void fd;
  await removerCertificadoAtivo(user.company_id);
  await logAction(user, "excluir", "fiscal_certificado", null, `${user.name} removeu o certificado A1 ativo`);
  revalidatePath("/fiscal");
  voltar("config", { ok: "Certificado removido. Nenhuma emissão será feita sem certificado." });
}

/** Lê os dados do tomador do formulário de emissão. */
function lerTomador(fd: FormData) {
  return {
    doc: texto(fd, "taker_doc"),
    name: texto(fd, "taker_name"),
    email: texto(fd, "taker_email"),
    phone: texto(fd, "taker_phone"),
    addressStreet: texto(fd, "taker_street"),
    addressNumber: texto(fd, "taker_number"),
    addressComplement: texto(fd, "taker_complement"),
    addressDistrict: texto(fd, "taker_district"),
    addressCity: texto(fd, "taker_city"),
    addressState: texto(fd, "taker_state"),
    addressZip: texto(fd, "taker_zip"),
    municipalityIbge: texto(fd, "taker_municipality_ibge"),
  };
}

export async function emitirNfseAction(fd: FormData) {
  const { user } = await requireModuleEdit("fiscal");
  const bruto = texto(fd, "amount");
  if (!valorValido(bruto)) {
    voltar("emitir", { erro: `Não consegui ler o valor "${bruto}". Use por exemplo 1.234,56.` });
  }
  const amountCents = parseMoney(bruto);
  const brutoDeducoes = texto(fd, "deductions");
  const deductionsCents = brutoDeducoes ? parseMoney(brutoDeducoes) : 0;
  const tok = texto(fd, "tok");
  const sourceType = texto(fd, "source_type") === "reservation" ? "reservation" : "manual";
  const sourceId = sourceType === "reservation" ? Number(fd.get("source_id")) || null : null;
  const takerId = Number(fd.get("taker_id")) || null;
  const serviceConfigId = Number(fd.get("service_config_id")) || 0;
  const competencia = texto(fd, "competence_date");

  const r = await emitirNfse({
    companyId: user.company_id,
    userId: user.id,
    idempotencyKey: tok,
    sourceType,
    sourceId,
    serviceConfigId,
    takerId: takerId && !texto(fd, "taker_doc") ? takerId : null,
    taker: texto(fd, "taker_doc") ? lerTomador(fd) : null,
    amountCents,
    competenceDate: competencia,
    description: texto(fd, "description"),
    deductionsCents,
    serviceCode: texto(fd, "service_code"),
    issRate: texto(fd, "iss_rate"),
    withholdingIndicator: texto(fd, "withholding_indicator"),
    permitirAdicional: texto(fd, "permitir_adicional") === "1",
  });

  if (!r.ok) {
    await logAction(user, "emitir", "fiscal_dps", r.dpsId ?? null, `${user.name} tentou emitir NFS-e — ${r.situacao}`, { code: r.code ?? null });
    voltar("emitir", { erro: r.erro, tok: r.situacao === "bloqueada" ? "" : tok, reserva: sourceId ? String(sourceId) : "" });
  }
  if (r.situacao === "processando") {
    await logAction(user, "emitir", "fiscal_dps", r.dpsId, `${user.name} enviou a DPS — aguardando confirmação oficial`);
    revalidatePath("/fiscal");
    voltar("notas", { ok: r.message });
  }
  await logAction(user, "emitir", "fiscal_nfse", r.nfseId, `${user.name} emitiu NFS-e ${r.number || ""} (${money(amountCents)})`, { dps_id: r.dpsId });
  revalidatePath("/fiscal");
  voltar("notas", { ok: `NFS-e ${r.number || ""} autorizada. XML e DANFSe disponíveis para download.` });
}

export async function consultarDpsAction(fd: FormData) {
  const { user } = await requireModuleEdit("fiscal");
  const id = Number(fd.get("id"));
  const r = await consultarDps({ companyId: user.company_id, userId: user.id, dpsId: id });
  revalidatePath("/fiscal");
  voltar("notas", r.ok ? { ok: r.mensagem } : { erro: r.erro });
}

export async function consultarNfseAction(fd: FormData) {
  const { user } = await requireModuleEdit("fiscal");
  const id = Number(fd.get("id"));
  const r = await consultarNfse({ companyId: user.company_id, userId: user.id, nfseId: id });
  revalidatePath("/fiscal");
  voltar("notas", r.ok ? { ok: r.mensagem } : { erro: r.erro });
}

export async function cancelarNfseAction(fd: FormData) {
  const { user } = await requireModuleEdit("fiscal");
  const id = Number(fd.get("id"));
  const r = await cancelarNfse({
    companyId: user.company_id,
    userId: user.id,
    nfseId: id,
    cMotivo: texto(fd, "c_motivo"),
    xMotivo: texto(fd, "x_motivo"),
  });
  if (r.ok) {
    await logAction(user, "cancelar", "fiscal_nfse", id, `${user.name} cancelou a NFS-e #${id}`);
  }
  revalidatePath("/fiscal");
  voltar("notas", r.ok ? { ok: r.mensagem } : { erro: r.erro });
}
