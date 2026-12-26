/**
 * MÓDULO FISCAL — tipos e validações PURAS (sem banco, sem next/*).
 *
 * Nenhum código de serviço, alíquota, regime ou município é fixado aqui: os
 * catálogos são apenas ENUMS de VALIDAÇÃO de valores digitados pelo usuário.
 * A lista oficial de códigos de tributação nacional (cTribNac) e as regras
 * municipais devem ser conferidas na documentação oficial antes da emissão
 * real (ver RELATORIO-MODULO-FISCAL.md, Pendências técnicas).
 */

export type AmbienteFiscal = "homologacao" | "producao";

/** tpAmb do leiaute nacional: 1 = produção, 2 = homologação (produção restrita). */
export const TP_AMB: Record<AmbienteFiscal, "1" | "2"> = {
  homologacao: "2",
  producao: "1",
};

export const AMBIENTES_FISCAIS: readonly AmbienteFiscal[] = ["homologacao", "producao"];

/** Regimes tributários aceitos (texto guardado no banco). */
export const REGIMES_TRIBUTARIOS = [
  "MEI",
  "SIMPLES_NACIONAL",
  "LUCRO_PRESUMIDO",
  "LUCRO_REAL",
  "IMUNE",
  "ISENTA",
] as const;
export type RegimeTributario = (typeof REGIMES_TRIBUTARIOS)[number];

/** Enquadramento tributário (subfaixa) — texto livre validado em lista fechada. */
export const ENQUADRAMENTOS = [
  "MEI",
  "MICROEMPRESA",
  "EMPRESA_PEQUENO_PORTE",
  "SIMPLES_NACIONAL",
  "LUCRO_PRESUMIDO",
  "LUCRO_REAL",
  "IMUNE",
  "ISENTA",
] as const;
export type EnquadramentoTributario = (typeof ENQUADRAMENTOS)[number];

export const INDICADORES_RETENCAO = ["nao", "sim"] as const;
export type IndicadorRetencao = (typeof INDICADORES_RETENCAO)[number];

export type StatusDps = "rascunho" | "enviando" | "processando" | "autorizada" | "rejeitada" | "falha" | "cancelada";
export type StatusNfse = "autorizada" | "cancelada";

export const STATUS_DPS_LABEL: Record<string, string> = {
  rascunho: "Rascunho",
  enviando: "Enviando",
  processando: "Aguardando confirmação",
  autorizada: "Autorizada",
  rejeitada: "Rejeitada",
  falha: "Falha no envio",
  cancelada: "Cancelada",
};

export const STATUS_NFSE_LABEL: Record<string, string> = {
  autorizada: "Autorizada",
  cancelada: "Cancelada",
};

/** Situação de validade do certificado A1 (apresentação). */
export type SituacaoCertificado = "valido" | "expirando" | "expirado" | "ausente";

export const DIAS_AVISO_CERTIFICADO = 30;

export function situacaoCertificado(
  validUntil: string | null | undefined,
  agora: Date = new Date(),
): SituacaoCertificado {
  if (!validUntil) return "ausente";
  const fim = new Date(validUntil);
  if (Number.isNaN(fim.getTime())) return "ausente";
  if (fim.getTime() <= agora.getTime()) return "expirado";
  const dias = (fim.getTime() - agora.getTime()) / 864e5;
  return dias <= DIAS_AVISO_CERTIFICADO ? "expirando" : "valido";
}

/* --------------------------- documentos --------------------------- */

export const onlyDigits = (s: string | null | undefined) => (s ?? "").replace(/\D/g, "");

/** CPF válido (11 dígitos + dígitos verificadores). */
export function cpfValido(valor: string): boolean {
  const d = onlyDigits(valor);
  if (d.length !== 11 || /^(\d)\1{10}$/.test(d)) return false;
  const dv = (base: string) => {
    let soma = 0;
    for (let i = 0; i < base.length; i++) soma += Number(base[i]) * (base.length + 1 - i);
    const resto = soma % 11;
    return resto < 2 ? 0 : 11 - resto;
  };
  const d1 = dv(d.slice(0, 9));
  const d2 = dv(d.slice(0, 9) + d1);
  return d === d.slice(0, 9) + String(d1) + String(d2);
}

/** CNPJ válido (14 dígitos + dígitos verificadores). */
export function cnpjValido(valor: string): boolean {
  const d = onlyDigits(valor);
  if (d.length !== 14 || /^(\d)\1{13}$/.test(d)) return false;
  const dv = (base: string, pesos: number[]) => {
    const soma = base.split("").reduce((acc, c, i) => acc + Number(c) * pesos[i], 0);
    const resto = soma % 11;
    return resto < 2 ? 0 : 11 - resto;
  };
  const d1 = dv(d.slice(0, 12), [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
  const d2 = dv(d.slice(0, 12) + d1, [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
  return d === d.slice(0, 12) + String(d1) + String(d2);
}

export function docTipo(valor: string): "CPF" | "CNPJ" | null {
  const d = onlyDigits(valor);
  if (d.length === 11 && cpfValido(d)) return "CPF";
  if (d.length === 14 && cnpjValido(d)) return "CNPJ";
  return null;
}

/** Código IBGE de município: exatamente 7 dígitos numéricos. */
export function ibgeValido(valor: string): boolean {
  return /^\d{7}$/.test(onlyDigits(valor)) && onlyDigits(valor).length === 7;
}

/** Código de tributação nacional: 6 dígitos (conferir tabela oficial vigente). */
export function codigoServicoValido(valor: string): boolean {
  return /^\d{6}$/.test(String(valor ?? "").trim());
}

export function emailValido(valor: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(valor.trim());
}

/* --------------------------- cadastro fiscal --------------------------- */

export type DadosFiscaisEmpresa = {
  legalName: string;
  tradeName: string;
  cnpj: string;
  municipalRegistration: string;
  addressStreet: string;
  addressNumber: string;
  addressComplement: string;
  addressDistrict: string;
  addressCity: string;
  addressState: string;
  addressZip: string;
  municipalityIbge: string;
  taxRegime: string;
  taxFramework: string;
  environment: string;
  dpsSeries: string;
  emissionEnabled: boolean;
};

export type ResultadoValidacao<T> = { ok: true; valor: T } | { ok: false; erro: string };

export function validarDadosFiscaisEmpresa(input: DadosFiscaisEmpresa): ResultadoValidacao<DadosFiscaisEmpresa> {
  const legalName = input.legalName.trim();
  const tradeName = input.tradeName.trim();
  const cnpj = onlyDigits(input.cnpj);
  const ug = input.municipalityIbge.trim();
  // UF e série aceitam apenas texto curto; nenhum valor tributário é presumido.
  if (legalName.length < 3) return { ok: false, erro: "Informe a razão social." };
  if (!cnpjValido(cnpj)) return { ok: false, erro: "CNPJ inválido. Confira os 14 dígitos." };
  if (!/^[A-Za-z0-9./-]{0,20}$/.test(input.municipalRegistration.trim())) {
    return { ok: false, erro: "Inscrição municipal inválida." };
  }
  if (!input.addressStreet.trim() || !input.addressNumber.trim()) {
    return { ok: false, erro: "Informe endereço e número do endereço fiscal." };
  }
  if (!input.addressCity.trim()) return { ok: false, erro: "Informe o município do endereço fiscal." };
  if (!/^[A-Z]{2}$/.test(input.addressState.trim().toUpperCase())) {
    return { ok: false, erro: "Informe a UF com 2 letras (ex.: MG)." };
  }
  if (!ibgeValido(ug)) return { ok: false, erro: "Código IBGE do município deve ter 7 dígitos." };
  if (!(REGIMES_TRIBUTARIOS as readonly string[]).includes(input.taxRegime)) {
    return { ok: false, erro: "Selecione um regime tributário válido." };
  }
  if (!(ENQUADRAMENTOS as readonly string[]).includes(input.taxFramework)) {
    return { ok: false, erro: "Selecione um enquadramento tributário válido." };
  }
  if (!(AMBIENTES_FISCAIS as readonly string[]).includes(input.environment)) {
    return { ok: false, erro: "Ambiente deve ser homologação ou produção." };
  }
  const dpsSeries = onlyDigits(input.dpsSeries);
  if (!/^\d{1,5}$/.test(dpsSeries)) return { ok: false, erro: "Série da DPS deve ter de 1 a 5 dígitos." };
  return {
    ok: true,
    valor: {
      ...input,
      legalName,
      tradeName: tradeName || legalName,
      cnpj,
      municipalRegistration: input.municipalRegistration.trim(),
      addressStreet: input.addressStreet.trim(),
      addressNumber: input.addressNumber.trim(),
      addressComplement: input.addressComplement.trim(),
      addressDistrict: input.addressDistrict.trim(),
      addressCity: input.addressCity.trim(),
      addressState: input.addressState.trim().toUpperCase(),
      addressZip: onlyDigits(input.addressZip),
      municipalityIbge: ug,
      dpsSeries,
      emissionEnabled: !!input.emissionEnabled,
    },
  };
}

/* --------------------------- configuração de serviço --------------------------- */

export const TRIBUTACOES_ISSQN = ["1", "2", "3", "4"] as const;
export type TributacaoIssqn = (typeof TRIBUTACOES_ISSQN)[number];

export type DadosServicoFiscal = {
  name: string;
  serviceCode: string;
  description: string;
  municipalTaxCode: string;
  issRate: string | number;
  incidenceMunicipalityIbge: string;
  withholdingIndicator: string;
  nbsCode: string;
  /** Tributação do ISSQN: 1 tributável, 2 imunidade, 3 exportação, 4 não incidência. */
  issqnTaxation?: string;
  /** CST do IBS/CBS (3 dígitos). */
  ibscbsCst?: string;
  /** Classificação tributária do IBS/CBS (6 dígitos). */
  ibscbsCClassTrib?: string;
  /** Indicador da operação do IBS/CBS (6 dígitos, Anexo VII). */
  ibscbsCIndOp?: string;
  /** NCM do bem móvel locado (8 dígitos; obrigatório só para 99.04.01). */
  ibscbsNcm?: string;
  ibscbsNcmDesc?: string;
  ibscbsNcmQty?: string | number;
  /** Percentuais aproximados de tributos (Lei 12.741/2012). */
  approxTaxFed?: string | number;
  approxTaxEst?: string | number;
  approxTaxMun?: string | number;
};

function percentual(input: string | number | undefined, rotulo: string): ResultadoValidacao<number> {
  const bruto = String(input ?? "").trim().replace(",", ".");
  const n = Number(bruto === "" ? "0" : bruto);
  if (!Number.isFinite(n) || n < 0 || n > 100) return { ok: false, erro: `${rotulo} deve estar entre 0 e 100.` };
  return { ok: true, valor: Math.round(n * 100) / 100 };
}

export function validarServicoFiscal(input: DadosServicoFiscal): ResultadoValidacao<{
  name: string;
  serviceCode: string;
  description: string;
  municipalTaxCode: string;
  issRate: number;
  incidenceMunicipalityIbge: string;
  withholdingIndicator: IndicadorRetencao;
  nbsCode: string;
  issqnTaxation: TributacaoIssqn;
  ibscbsCst: string;
  ibscbsCClassTrib: string;
  ibscbsCIndOp: string;
  ibscbsNcm: string;
  ibscbsNcmDesc: string;
  ibscbsNcmQty: number;
  approxTaxFed: number;
  approxTaxEst: number;
  approxTaxMun: number;
}> {
  const name = input.name.trim();
  const serviceCode = input.serviceCode.trim();
  const description = input.description.trim();
  const municipalTaxCode = input.municipalTaxCode.trim();
  const taxa = String(input.issRate ?? "").trim().replace(",", ".");
  const issRate = Number(taxa === "" ? "0" : taxa);
  const ibge = input.incidenceMunicipalityIbge.trim();
  const nbs = input.nbsCode.trim();
  const issqnTaxation = String(input.issqnTaxation ?? "1").trim();
  const cst = String(input.ibscbsCst ?? "").trim();
  const cClassTrib = String(input.ibscbsCClassTrib ?? "").trim();
  const cIndOp = String(input.ibscbsCIndOp ?? "").trim();
  const ncm = onlyDigits(input.ibscbsNcm ?? "");
  const ncmDesc = String(input.ibscbsNcmDesc ?? "").trim();
  const qtdBruta = String(input.ibscbsNcmQty ?? "").trim().replace(",", ".");
  const ncmQty = Number(qtdBruta === "" ? "0" : qtdBruta);

  if (name.length < 2) return { ok: false, erro: "Informe um nome para o serviço." };
  if (!codigoServicoValido(serviceCode)) {
    return { ok: false, erro: "Código de serviço (tributação nacional) deve ter 6 dígitos." };
  }
  if (description.length < 5) return { ok: false, erro: "Descreva o serviço (mínimo 5 caracteres)." };
  if (municipalTaxCode && !/^\d{3}$/.test(municipalTaxCode)) {
    return { ok: false, erro: "Código de tributação municipal deve ter 3 dígitos (ou fique vazio)." };
  }
  if (!Number.isFinite(issRate) || issRate < 0 || issRate > 100) {
    return { ok: false, erro: "Alíquota de ISS deve estar entre 0 e 100." };
  }
  if (!ibgeValido(ibge)) return { ok: false, erro: "Município de incidência (IBGE) deve ter 7 dígitos." };
  if (!(INDICADORES_RETENCAO as readonly string[]).includes(input.withholdingIndicator)) {
    return { ok: false, erro: "Indicador de retenção inválido." };
  }
  if (nbs && !/^\d{9}$/.test(nbs)) return { ok: false, erro: "Código NBS deve ter 9 dígitos." };
  if (!(TRIBUTACOES_ISSQN as readonly string[]).includes(issqnTaxation)) {
    return { ok: false, erro: "Tributação do ISSQN inválida." };
  }
  if (cst && !/^\d{3}$/.test(cst)) return { ok: false, erro: "CST do IBS/CBS deve ter 3 dígitos." };
  if (cClassTrib && !/^\d{6}$/.test(cClassTrib)) return { ok: false, erro: "Classificação tributária IBS/CBS deve ter 6 dígitos." };
  if (cIndOp && !/^\d{6}$/.test(cIndOp)) return { ok: false, erro: "Indicador da operação IBS/CBS deve ter 6 dígitos." };
  if (ncm && !/^\d{8}$/.test(ncm)) return { ok: false, erro: "NCM do bem móvel deve ter 8 dígitos." };
  if (ncmDesc.length > 150) return { ok: false, erro: "Descrição do bem móvel longa demais (máximo 150)." };
  if (!Number.isInteger(ncmQty) || ncmQty < 0 || ncmQty > 999) {
    return { ok: false, erro: "Quantidade do bem móvel deve ser um número inteiro de 0 a 999." };
  }
  const fed = percentual(input.approxTaxFed, "Tributos aproximados federais (%)");
  if (!fed.ok) return fed;
  const est = percentual(input.approxTaxEst, "Tributos aproximados estaduais (%)");
  if (!est.ok) return est;
  const mun = percentual(input.approxTaxMun, "Tributos aproximados municipais (%)");
  if (!mun.ok) return mun;
  return {
    ok: true,
    valor: {
      name,
      serviceCode,
      description,
      municipalTaxCode,
      issRate: Math.round(issRate * 10000) / 10000,
      incidenceMunicipalityIbge: ibge,
      withholdingIndicator: input.withholdingIndicator as IndicadorRetencao,
      nbsCode: nbs,
      issqnTaxation: issqnTaxation as TributacaoIssqn,
      ibscbsCst: cst,
      ibscbsCClassTrib: cClassTrib,
      ibscbsCIndOp: cIndOp,
      ibscbsNcm: ncm,
      ibscbsNcmDesc: ncmDesc,
      ibscbsNcmQty: ncmQty,
      approxTaxFed: fed.valor,
      approxTaxEst: est.valor,
      approxTaxMun: mun.valor,
    },
  };
}

/**
 * Confere se o serviço tem os dados que o leiaute 1.02 exige para emitir.
 * Usado antes de gerar/enviar a DPS (falha fechada com mensagem clara).
 */
export function validarServicoParaEmissao(s: {
  service_code?: string | null;
  description?: string | null;
  municipal_tax_code?: string | null;
  nbs_code?: string | null;
  issqn_taxation?: string | null;
  ibscbs_cst?: string | null;
  ibscbs_c_class_trib?: string | null;
  ibscbs_c_ind_op?: string | null;
  ibscbs_ncm?: string | null;
  ibscbs_ncm_desc?: string | null;
  ibscbs_ncm_qty?: number | null;
}): ResultadoValidacao<null> {
  const code = String(s.service_code ?? "").trim();
  const nbs = String(s.nbs_code ?? "").trim();
  const cst = String(s.ibscbs_cst ?? "").trim();
  const cClassTrib = String(s.ibscbs_c_class_trib ?? "").trim();
  const cIndOp = String(s.ibscbs_c_ind_op ?? "").trim();
  const tributacao = String(s.issqn_taxation ?? "1").trim();
  const mun = String(s.municipal_tax_code ?? "").trim();
  if (mun && !/^\d{3}$/.test(mun)) {
    return { ok: false, erro: "O código de tributação municipal deve ter 3 dígitos (ou fique vazio)." };
  }
  if (!/^\d{9}$/.test(nbs)) {
    return { ok: false, erro: "Complete o serviço fiscal: informe o código NBS com 9 dígitos (Anexo B)." };
  }
  if (!/^\d{3}$/.test(cst)) return { ok: false, erro: "Complete o serviço fiscal: informe o CST do IBS/CBS com 3 dígitos." };
  if (!/^\d{6}$/.test(cClassTrib)) {
    return { ok: false, erro: "Complete o serviço fiscal: informe a classificação tributária (cClassTrib) com 6 dígitos." };
  }
  if (!/^\d{6}$/.test(cIndOp)) {
    return { ok: false, erro: "Complete o serviço fiscal: informe o indicador da operação IBS/CBS (cIndOp) com 6 dígitos." };
  }
  if (code.startsWith("99") && tributacao !== "4") {
    return { ok: false, erro: "Para o código 99.xx, selecione a tributação do ISSQN 'Não incidência (4)' no serviço fiscal." };
  }
  if (code === "990401") {
    const ncm = String(s.ibscbs_ncm ?? "").trim();
    const desc = String(s.ibscbs_ncm_desc ?? "").trim();
    const qty = Number(s.ibscbs_ncm_qty ?? 0);
    if (!/^\d{8}$/.test(ncm)) {
      return { ok: false, erro: "Para locação de bens móveis (99.04.01), informe o NCM do bem móvel (8 dígitos)." };
    }
    if (!desc) return { ok: false, erro: "Para locação de bens móveis (99.04.01), descreva o bem móvel locado." };
    if (!Number.isInteger(qty) || qty < 1 || qty > 999) {
      return { ok: false, erro: "Para locação de bens móveis (99.04.01), informe a quantidade de bens (1 a 999)." };
    }
  }
  if (!String(s.description ?? "").trim()) return { ok: false, erro: "Serviço fiscal sem descrição configurada." };
  return { ok: true, valor: null };
}

/* --------------------------- tomador --------------------------- */

export type DadosTomador = {
  doc: string;
  name: string;
  email: string;
  phone: string;
  addressStreet: string;
  addressNumber: string;
  addressComplement: string;
  addressDistrict: string;
  addressCity: string;
  addressState: string;
  addressZip: string;
  municipalityIbge: string;
};

export function validarTomador(input: DadosTomador): ResultadoValidacao<
  DadosTomador & { docType: "CPF" | "CNPJ"; doc: string; addressState: string; municipalityIbge: string }
> {
  const doc = onlyDigits(input.doc);
  const tipo = docTipo(doc);
  if (!tipo) return { ok: false, erro: "CPF/CNPJ do tomador inválido." };
  const name = input.name.trim();
  if (name.length < 2) return { ok: false, erro: "Informe o nome do tomador." };
  if (input.email.trim() && !emailValido(input.email)) return { ok: false, erro: "E-mail do tomador inválido." };
  const uf = input.addressState.trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(uf)) return { ok: false, erro: "UF do tomador deve ter 2 letras." };
  if (!ibgeValido(input.municipalityIbge)) {
    return { ok: false, erro: "Código IBGE do município do tomador deve ter 7 dígitos." };
  }
  return {
    ok: true,
    valor: {
      docType: tipo,
      doc,
      name,
      email: input.email.trim(),
      phone: input.phone.trim(),
      addressStreet: input.addressStreet.trim(),
      addressNumber: input.addressNumber.trim(),
      addressComplement: input.addressComplement.trim(),
      addressDistrict: input.addressDistrict.trim(),
      addressCity: input.addressCity.trim(),
      addressState: uf,
      addressZip: onlyDigits(input.addressZip),
      municipalityIbge: input.municipalityIbge.trim(),
    },
  };
}

/* --------------------------- valores --------------------------- */

/** Converte centavos para o decimal do XML (12345 -> "123.45"). */
export function centavosParaDecimal(cents: number): string {
  const n = Math.round(Number(cents));
  if (!Number.isFinite(n)) return "0.00";
  const sinal = n < 0 ? "-" : "";
  const abs = Math.abs(n);
  return `${sinal}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
}

/** Percentual (12.5) para o decimal do XML ("12.50"). */
export function percentualParaDecimal(pct: number): string {
  const n = Number.isFinite(pct) ? pct : 0;
  return (Math.round(n * 100) / 100).toFixed(2);
}
