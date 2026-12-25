/**
 * DPS (Declaração de Prestação de Serviços) — construção do XML e do Id.
 *
 * Leiaute oficial 1.02 (NT SE/CGNFS-e 009), namespace
 * http://www.sped.fazenda.gov.br/nfse. A ordem dos elementos segue o XSD
 * oficial de produção restrita (esquemas-xsd-producao-restrita-20261208):
 *   tpAmb, dhEmi, verAplic, serie, nDPS, dCompet, tpEmit, finNFSe, cLocEmi,
 *   prest, toma, indDest, serv, valores, IBSCBS (opcional).
 * Regras de negócio aplicadas (Anexo I 1.02):
 *   - prest/xNome e prest/end não são informados quando tpEmit = 1 (E0121);
 *   - opSimpNac é numérico (1 não optante, 2 MEI, 3 ME/EPP) e regEspTrib é
 *     obrigatório (0 = Nenhum);
 *   - totTrib para não optante usa pTotTrib (federal/estadual/municipal) e
 *     não indTotTrib (E0713);
 *   - cTribNac 99.04.01 exige IBSCBS/bensMoveis (E0963) e tribISSQN 4;
 *   - cNBS é obrigatório quando há grupo IBSCBS (E0322).
 *
 * Nenhum código de serviço, alíquota ou enquadramento é fixado aqui: os
 * códigos e percentuais vêm do cadastro de serviço da empresa.
 */

export const NFSE_NAMESPACE = "http://www.sped.fazenda.gov.br/nfse";

/** Versão do leiaute usada na geração (XSD 1.02 de 08/12/2026). */
export const VERSAO_LAYOUT_DPS = "1.02";

/** Escapa texto para XML (texto e atributos). */
export function escXml(valor: string | number | null | undefined): string {
  return String(valor ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * Id da DPS: "DPS" + IBGE (7) + tipo de documento (1: CPF=1, CNPJ=2) +
 * documento (14, zeros à esquerda) + série (5) + número (15) = 45 caracteres.
 */
export function montarDpsId(entrada: {
  municipalityIbge: string;
  docType: "CPF" | "CNPJ";
  doc: string;
  series: string;
  number: number;
}): string {
  const ibge = entrada.municipalityIbge.replace(/\D/g, "").padStart(7, "0").slice(-7);
  const tipo = entrada.docType === "CNPJ" ? "2" : "1";
  const doc = entrada.doc.replace(/\D/g, "").padStart(14, "0").slice(-14);
  const serie = entrada.series.replace(/\D/g, "").padStart(5, "0").slice(-5);
  const numero = String(Math.max(0, Math.trunc(entrada.number))).padStart(15, "0").slice(-15);
  return `DPS${ibge}${tipo}${doc}${serie}${numero}`;
}

/** opSimpNac: 1 não optante, 2 MEI, 3 optante ME/EPP. */
export function opcaoSimplesNacional(taxRegime: string): "1" | "2" | "3" {
  const r = String(taxRegime ?? "").trim().toUpperCase();
  if (r === "MEI") return "2";
  if (r === "SIMPLES_NACIONAL") return "3";
  return "1";
}

export type IbscbsBemMovel = { ncm: string; descricao: string; quantidade: number };

export type DpsInput = {
  dpsId: string;
  environment: "homologacao" | "producao";
  issueAt: string; // ISO 8601 com fuso (ex.: 2026-12-22T10:00:00-03:00)
  series: string;
  number: number;
  competenceDate: string; // YYYY-MM-DD
  issuer: {
    cnjp: string;
    municipalRegistration: string;
    name: string;
    addressStreet: string;
    addressNumber: string;
    addressComplement: string;
    addressDistrict: string;
    addressCity: string;
    addressState: string;
    addressZip: string;
    municipalityIbge: string;
    taxRegime: string;
  };
  taker: {
    docType: "CPF" | "CNPJ";
    doc: string;
    name: string;
    email: string;
    addressStreet: string;
    addressNumber: string;
    addressComplement: string;
    addressDistrict: string;
    addressCity: string;
    addressState: string;
    addressZip: string;
    municipalityIbge: string;
  };
  service: {
    serviceCode: string;
    municipalTaxCode: string;
    description: string;
    nbsCode: string;
    incidenceMunicipalityIbge: string;
    issRate: number;
    withholdingIndicator: "nao" | "sim";
    /** 1 operação tributável; 4 não incidência (obrigatório 4 para 99.xx). */
    issqnTaxation: string;
    /** Percentuais aproximados de tributos (Lei 12.741/2012) — não optante SN. */
    approxTax: { fed: number; est: number; mun: number };
    /** Classificação IBS/CBS declarada pelo emitente. */
    ibscbs: {
      cst: string;
      cClassTrib: string;
      cIndOp: string;
      bensMoveis?: IbscbsBemMovel | null;
    } | null;
  };
  amountCents: number;
};

const tpAmb = (amb: DpsInput["environment"]) => (amb === "producao" ? "1" : "2");
const tpRetISSQN = (ind: "nao" | "sim") => (ind === "sim" ? "2" : "1");

function dec2(valor: number): string {
  const n = Number(valor);
  return (Number.isFinite(n) ? Math.round(n * 100) / 100 : 0).toFixed(2);
}

/**
 * Gera o XML da DPS AINDA SEM ASSINATURA, junto com o trecho canônico de
 * infDPS (o que será assinado). A assinatura é anexada por xml-sign.ts.
 */
export function montarDpsXml(dados: DpsInput): { xmlSemAssinatura: string; infDpsCanonico: string } {
  // O grupo infDPS é montado sem declaração de namespace; a canonicalização
  // (xml-sign.ts) herda o namespace do elemento raiz DPS.
  const opSimpNac = opcaoSimplesNacional(dados.issuer.taxRegime);
  const sv = dados.service;

  const totTrib =
    opSimpNac === "1"
      ? `<totTrib><pTotTrib><pTotTribFed>${dec2(sv.approxTax.fed)}</pTotTribFed>` +
        `<pTotTribEst>${dec2(sv.approxTax.est)}</pTotTribEst>` +
        `<pTotTribMun>${dec2(sv.approxTax.mun)}</pTotTribMun></pTotTrib></totTrib>`
      : // Para MEI/ME/EPP o leiaute usa o percentual do Simples Nacional.
        // A emissão para esses regimes ainda não é liberada no serviço.
        `<totTrib><pTotTribSN>0.00</pTotTribSN></totTrib>`;

  const ibscbs = sv.ibscbs
    ? `<IBSCBS>` +
      (sv.ibscbs.cIndOp ? `<cIndOp>${escXml(sv.ibscbs.cIndOp)}</cIndOp>` : "") +
      (sv.ibscbs.bensMoveis
        ? `<bensMoveis><cNCMBemMovel>${escXml(sv.ibscbs.bensMoveis.ncm)}</cNCMBemMovel>` +
          `<xNCMBemMovel>${escXml(sv.ibscbs.bensMoveis.descricao)}</xNCMBemMovel>` +
          `<qtdNCMBemMovel>${escXml(sv.ibscbs.bensMoveis.quantidade)}</qtdNCMBemMovel></bensMoveis>`
        : "") +
      `<valores><trib><CST>${escXml(sv.ibscbs.cst)}</CST>` +
      `<cClassTrib>${escXml(sv.ibscbs.cClassTrib)}</cClassTrib></trib></valores>` +
      `</IBSCBS>`
    : "";

  const infDps = [
    `<infDPS Id="${escXml(dados.dpsId)}">`,
    `<tpAmb>${tpAmb(dados.environment)}</tpAmb>`,
    `<dhEmi>${escXml(dados.issueAt)}</dhEmi>`,
    `<verAplic>loco-fiscal-1.0</verAplic>`,
    `<serie>${escXml(dados.series)}</serie>`,
    `<nDPS>${escXml(dados.number)}</nDPS>`,
    `<dCompet>${escXml(dados.competenceDate)}</dCompet>`,
    `<tpEmit>1</tpEmit>`,
    `<finNFSe>0</finNFSe>`,
    `<cLocEmi>${escXml(dados.issuer.municipalityIbge)}</cLocEmi>`,
    `<prest>`,
    `<CNPJ>${escXml(dados.issuer.cnjp)}</CNPJ>`,
    dados.issuer.municipalRegistration ? `<IM>${escXml(dados.issuer.municipalRegistration)}</IM>` : "",
    `<regTrib><opSimpNac>${opSimpNac}</opSimpNac><regEspTrib>0</regEspTrib></regTrib>`,
    `</prest>`,
    `<toma>`,
    dados.taker.docType === "CNPJ" ? `<CNPJ>${escXml(dados.taker.doc)}</CNPJ>` : `<CPF>${escXml(dados.taker.doc)}</CPF>`,
    `<xNome>${escXml(dados.taker.name)}</xNome>`,
    `<end>`,
    `<endNac><cMun>${escXml(dados.taker.municipalityIbge)}</cMun><CEP>${escXml(dados.taker.addressZip)}</CEP></endNac>`,
    `<xLgr>${escXml(dados.taker.addressStreet)}</xLgr>`,
    `<nro>${escXml(dados.taker.addressNumber)}</nro>`,
    dados.taker.addressComplement ? `<xCpl>${escXml(dados.taker.addressComplement)}</xCpl>` : "",
    `<xBairro>${escXml(dados.taker.addressDistrict)}</xBairro>`,
    `</end>`,
    dados.taker.email ? `<email>${escXml(dados.taker.email)}</email>` : "",
    `</toma>`,
    `<indDest>0</indDest>`,
    `<serv>`,
    `<locPrest><cLocPrestacao>${escXml(sv.incidenceMunicipalityIbge)}</cLocPrestacao></locPrest>`,
    `<cServ>`,
    `<cTribNac>${escXml(sv.serviceCode)}</cTribNac>`,
    sv.municipalTaxCode ? `<cTribMun>${escXml(sv.municipalTaxCode)}</cTribMun>` : "",
    sv.nbsCode ? `<cNBS>${escXml(sv.nbsCode)}</cNBS>` : "",
    `<xDescServ>${escXml(sv.description)}</xDescServ>`,
    `</cServ>`,
    `</serv>`,
    `<valores>`,
    `<vServPrest><vServ>${formatarValor(dados.amountCents)}</vServ></vServPrest>`,
    `<trib>`,
    `<tribMun>`,
    `<tribISSQN>${escXml(sv.issqnTaxation || "1")}</tribISSQN>`,
    `<tpRetISSQN>${tpRetISSQN(sv.withholdingIndicator)}</tpRetISSQN>`,
    `</tribMun>`,
    totTrib,
    `</trib>`,
    `</valores>`,
    ibscbs,
    `</infDPS>`,
  ].join("");

  const xmlSemAssinatura =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<DPS xmlns="${NFSE_NAMESPACE}" versao="${VERSAO_LAYOUT_DPS}">` +
    infDps +
    `</DPS>`;
  return { xmlSemAssinatura, infDpsCanonico: infDps };
}

function formatarValor(cents: number): string {
  const n = Math.round(Number(cents));
  return `${Math.floor(n / 100)}.${String(Math.abs(n % 100)).padStart(2, "0")}`;
}

/** Evento de cancelamento (pedido): estrutura mínima de pedRegEvento. */
export function montarPedidoCancelamentoXml(entrada: {
  accessKey: string;
  eventId: string; // "PRE" + chave (50) + código do evento (6)
  cMotivo: "1" | "2" | "9";
  xMotivo: string;
  issueAt: string;
  environment: "homologacao" | "producao";
}): { xmlSemAssinatura: string; infEventoCanonico: string } {
  const infPedReg = [
    `<infPedReg Id="${escXml(entrada.eventId)}">`,
    `<tpAmb>${tpAmb(entrada.environment)}</tpAmb>`,
    `<verAplic>loco-fiscal-1.0</verAplic>`,
    `<dhEvento>${escXml(entrada.issueAt)}</dhEvento>`,
    `<chNFSe>${escXml(entrada.accessKey)}</chNFSe>`,
    `<e101101>`,
    `<cMotivo>${escXml(entrada.cMotivo)}</cMotivo>`,
    `<xMotivo>${escXml(entrada.xMotivo)}</xMotivo>`,
    `</e101101>`,
    `</infPedReg>`,
  ].join("");
  const xmlSemAssinatura =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<pedRegEvento xmlns="${NFSE_NAMESPACE}" versao="${VERSAO_LAYOUT_DPS}">` +
    infPedReg +
    `</pedRegEvento>`;
  return { xmlSemAssinatura, infEventoCanonico: infPedReg };
}

/** Motivos de cancelamento permitidos no evento e101101. */
export const MOTIVOS_CANCELAMENTO: { value: "1" | "2" | "9"; label: string }[] = [
  { value: "1", label: "Erro na emissão" },
  { value: "2", label: "Serviço não prestado" },
  { value: "9", label: "Outro motivo" },
];
