/**
 * MÓDULO FISCAL — testes de validação, assinatura, certificado cifrado,
 * idempotência, autorização oficial e isolamento entre empresas.
 *
 * IMPORTANTE: o `fetch` injetado aqui exercita apenas o PARSER e o fluxo de
 * estados. Nenhuma resposta é fabricada pelo sistema; os testes NÃO são
 * homologação e não usam dados reais. O certificado em tests/fixtures/fiscal é
 * autoassinado, fictício, gerado com OpenSSL só para os testes.
 */
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createTestDb, resetTestDb } from "./helpers/d1.ts";
import { getDb, run } from "../src/lib/db.ts";

import {
  cpfValido,
  cnpjValido,
  docTipo,
  ibgeValido,
  codigoServicoValido,
  situacaoCertificado,
  validarDadosFiscaisEmpresa,
  validarServicoFiscal,
  validarTomador,
  centavosParaDecimal,
  type DadosFiscaisEmpresa,
} from "../src/lib/fiscal/types.ts";
import { NFSE_NAMESPACE, montarDpsId, montarDpsXml, montarPedidoCancelamentoXml } from "../src/lib/fiscal/dps.ts";
import { assinarXml, verificarXmlAssinado } from "../src/lib/fiscal/xml-sign.ts";
import {
  ErroCertificado,
  lerPkcs12,
  lerX509,
  fingerprintSha256,
  derParaPem,
} from "../src/lib/fiscal/certificado-pkcs12.ts";
import {
  __definirChaveCertificadoTeste,
  certificadoAtivo,
  interpretarCertificado,
  obterMaterialAssinatura,
  salvarCertificado,
  removerCertificadoAtivo,
} from "../src/lib/fiscal/certificado.ts";
import {
  interpretarRespostaAutorizacao,
  interpretarRespostaConsultaNfse,
  interpretarRespostaDps,
  interpretarRespostaEvento,
  gzipBase64,
  gunzipBase64,
  type FetchNfse,
} from "../src/lib/fiscal/nfse-nacional.ts";
import {
  obterArquivoFiscal,
  obterConfigFiscal,
  obterDpsFiscal,
  obterNotaFiscal,
  salvarConfigFiscal,
  salvarServicoFiscal,
  listarNotasFiscais,
  listarEventosFiscais,
  listarOperacoesFiscais,
  buscarReservasParaVinculo,
  prefillReservaParaEmissao,
  listarNotasDaReserva,
  listarDpsDaReserva,
  listarArquivosDaNota,
} from "../src/lib/fiscal/db.ts";
import { cancelarNfse, consultarDps, consultarNfse, emitirNfse } from "../src/lib/fiscal/service.ts";
import {
  calcularValoresFiscais,
  montarComponentesValores,
  montarDescricaoFiscal,
  montarPrefillReserva,
  separarEnderecoNumero,
  somarComponentesSelecionados,
  sugestaoComponentesFiscais,
} from "../src/lib/fiscal/reserva.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FIX = path.join(ROOT, "tests/fixtures/fiscal");
const SENHA = "teste-fiscal-123";
const CHAVE_CIFRA_TESTE = "chave-de-teste-fiscal-0123456789abcdef";
const BASE = "https://sefin.test.invalid";

const PFX = new Uint8Array(fs.readFileSync(path.join(FIX, "cert.pfx")));
const PEM = new Uint8Array(fs.readFileSync(path.join(FIX, "cert-chave.pem")));

const EMPRESA: DadosFiscaisEmpresa = {
  legalName: "RossFest Teste Ltda",
  tradeName: "RossFest",
  cnpj: "11.222.333/0001-81",
  municipalRegistration: "12345",
  addressStreet: "Av. Teste",
  addressNumber: "100",
  addressComplement: "Sala 1",
  addressDistrict: "Centro",
  addressCity: "Uberlândia",
  addressState: "MG",
  addressZip: "38400-000",
  municipalityIbge: "3170206",
  taxRegime: "LUCRO_PRESUMIDO",
  taxFramework: "LUCRO_PRESUMIDO",
  environment: "homologacao",
  dpsSeries: "1",
  emissionEnabled: true,
};

const TOMADOR = {
  doc: "52998224725", // CPF válido de exemplo
  name: "Cliente Teste",
  email: "cliente@exemplo.test",
  phone: "34999990000",
  addressStreet: "Rua Cliente",
  addressNumber: "50",
  addressComplement: "",
  addressDistrict: "Bairro",
  addressCity: "Uberlândia",
  addressState: "MG",
  addressZip: "38400001",
  municipalityIbge: "3170206",
};

/** Chave de acesso fictícia de 50 dígitos (apenas para o teste do parser). */
function chaveFake(sufixo: string): string {
  // IBGE(7) + tipo CNPJ(1) + CNPJ(14) = 22, + 23 zeros + 5 dígitos = 50.
  const base = "3170206" + "2" + "11222333000181" + "0".repeat(23) + sufixo.padStart(5, "0");
  assert.equal(base.length, 50);
  return base;
}
const CHAVE_AUTH = chaveFake("10001");
const CHAVE_RECON = chaveFake("20002");

let certificadoOk = false;

before(async () => {
  resetTestDb();
  createTestDb();
  __definirChaveCertificadoTeste(CHAVE_CIFRA_TESTE);
  await run(`INSERT OR IGNORE INTO companies (id, name, active) VALUES (1, 'Empresa A', 1)`);
  await run(`INSERT OR IGNORE INTO companies (id, name, active) VALUES (2, 'Empresa B', 1)`);
  await run(
    `INSERT OR IGNORE INTO users (id, name, username, password_hash, role, company_id, active) VALUES
      (1, 'Dono A', 'fiscal-dono-a', 'x', 'owner', 1, 1),
      (2, 'Dono B', 'fiscal-dono-b', 'x', 'owner', 2, 1)`,
  );
  const cfg = await salvarConfigFiscal(1, EMPRESA);
  assert.ok(cfg.ok, "configuração fiscal de teste deve salvar");
  const srv = await salvarServicoFiscal(1, null, {
    name: "Serviço de teste",
    serviceCode: "010101",
    description: "Serviço de teste para validação do módulo fiscal",
    municipalTaxCode: "101",
    issRate: "5",
    incidenceMunicipalityIbge: "3170206",
    withholdingIndicator: "nao",
    nbsCode: "118066300",
    issqnTaxation: "1",
    ibscbsCst: "000",
    ibscbsCClassTrib: "000001",
    ibscbsCIndOp: "010106",
    approxTaxFed: "0",
    approxTaxEst: "0",
    approxTaxMun: "0",
  });
  assert.ok(srv.ok, "serviço fiscal de teste deve salvar");
});

describe("1) validações puras (sem dados fixos de tributação)", () => {
  it("CPF/CNPJ, IBGE e código de serviço", () => {
    assert.equal(cpfValido("529.982.247-25"), true);
    assert.equal(cpfValido("111.111.111-11"), false);
    assert.equal(cnpjValido("11.222.333/0001-81"), true);
    assert.equal(cnpjValido("11.222.333/0001-80"), false);
    assert.equal(docTipo("52998224725"), "CPF");
    assert.equal(docTipo("11222333000181"), "CNPJ");
    assert.equal(docTipo("123"), null);
    assert.equal(ibgeValido("3170206"), true);
    assert.equal(ibgeValido("317020"), false);
    assert.equal(codigoServicoValido("010101"), true);
    assert.equal(codigoServicoValido("123"), false);
    assert.equal(centavosParaDecimal(123456), "1234.56");
  });

  it("cadastro fiscal rejeita CNPJ inválido e aceita cadastro válido", async () => {
    const ruim = await salvarConfigFiscal(2, { ...EMPRESA, cnpj: "00.000.000/0000-00" });
    assert.equal(ruim.ok, false);
    const v = validarDadosFiscaisEmpresa({ ...EMPRESA, municipalityIbge: "123" });
    assert.equal(v.ok, false);
    const bom = await salvarConfigFiscal(2, {
      ...EMPRESA,
      legalName: "Empresa B Ltda",
      cnpj: "45.723.174/0001-10",
      environment: "homologacao",
      emissionEnabled: false,
    });
    assert.ok(bom.ok, bom.ok ? "" : bom.erro);
  });

  it("serviço fiscal e tomador validam campos obrigatórios", () => {
    assert.equal(validarServicoFiscal({
      name: "X", serviceCode: "1", description: "curta", municipalTaxCode: "", issRate: "5",
      incidenceMunicipalityIbge: "3170206", withholdingIndicator: "nao", nbsCode: "",
    }).ok, false);
    assert.equal(validarTomador({ ...TOMADOR, doc: "123" }).ok, false);
    assert.equal(validarTomador({ ...TOMADOR, municipalityIbge: "1" }).ok, false);
    assert.equal(validarTomador(TOMADOR).ok, true);
  });

  it("situação do certificado: válido, expirando, expirado, ausente", () => {
    const agora = new Date("2026-12-22T12:00:00Z");
    assert.equal(situacaoCertificado("2027-12-22T00:00:00Z", agora), "valido");
    assert.equal(situacaoCertificado("2027-01-05T00:00:00Z", agora), "expirando");
    assert.equal(situacaoCertificado("2026-01-01T00:00:00Z", agora), "expirado");
    assert.equal(situacaoCertificado(null, agora), "ausente");
  });
});

describe("2) DPS, XML e assinatura digital", () => {
  it("Id da DPS tem 45 caracteres no padrão oficial", () => {
    const id = montarDpsId({ municipalityIbge: "3170206", docType: "CNPJ", doc: "11222333000181", series: "1", number: 7 });
    assert.equal(id.length, 45);
    assert.ok(id.startsWith("DPS3170206211222333000181"));
    assert.ok(id.endsWith("000000000000007"));
    assert.ok(/^[A-Z0-9]+$/.test(id));
  });

  it("XML da DPS usa dados configurados (nada de alíquota/código fixo)", () => {
    const id = montarDpsId({ municipalityIbge: "3170206", docType: "CNPJ", doc: "11222333000181", series: "1", number: 1 });
    const { xmlSemAssinatura, infDpsCanonico } = montarDpsXml({
      dpsId: id, environment: "homologacao", issueAt: "2026-12-22T10:00:00-03:00",
      series: "1", number: 1, competenceDate: "2026-12-22",
      issuer: {
        cnjp: "11222333000181", municipalRegistration: "12345", name: "RossFest Teste Ltda",
        addressStreet: "Av. Teste", addressNumber: "100", addressComplement: "", addressDistrict: "Centro",
        addressCity: "Uberlândia", addressState: "MG", addressZip: "38400000",
        municipalityIbge: "3170206", taxRegime: "SIMPLES_NACIONAL",
      },
      taker: {
        docType: "CPF", doc: "52998224725", name: "Cliente Teste", email: "cliente@exemplo.test",
        addressStreet: "Rua Cliente", addressNumber: "50", addressComplement: "", addressDistrict: "Bairro",
        addressCity: "Uberlândia", addressState: "MG", addressZip: "38400001", municipalityIbge: "3170206",
      },
      service: {
        serviceCode: "010101", municipalTaxCode: "101", description: "Serviço de teste para validação do módulo fiscal",
        nbsCode: "118066300", incidenceMunicipalityIbge: "3170206", issRate: 5, withholdingIndicator: "nao",
        issqnTaxation: "1", approxTax: { fed: 1.5, est: 0, mun: 0 },
        ibscbs: { cst: "000", cClassTrib: "000001", cIndOp: "010106", bensMoveis: null },
      },
      amountCents: 100000,
    });
    assert.ok(xmlSemAssinatura.startsWith('<?xml version="1.0" encoding="UTF-8"?>'));
    assert.ok(xmlSemAssinatura.includes(`xmlns="${NFSE_NAMESPACE}"`));
    assert.ok(xmlSemAssinatura.includes("<tpAmb>2</tpAmb>"));
    assert.ok(xmlSemAssinatura.includes("<finNFSe>0</finNFSe>"));
    assert.ok(xmlSemAssinatura.includes("<indDest>0</indDest>"));
    assert.ok(!xmlSemAssinatura.includes("<pAliq>"));
    assert.ok(xmlSemAssinatura.includes("<opSimpNac>3</opSimpNac><regEspTrib>0</regEspTrib>"));
    assert.ok(xmlSemAssinatura.includes("<pTotTribSN>0.00</pTotTribSN>"));
    assert.ok(xmlSemAssinatura.includes("<cNBS>118066300</cNBS><xDescServ>"));
    assert.ok(xmlSemAssinatura.includes("<CST>000</CST><cClassTrib>000001</cClassTrib>"));
    assert.ok(!xmlSemAssinatura.includes("<xNome>RossFest"));
    assert.ok(xmlSemAssinatura.includes("<vServ>1000.00</vServ>"));
    assert.ok(infDpsCanonico.startsWith(`<infDPS Id="${id}">`));
  });

  it("assina o infDPS e a verificação detecta adulteração", async () => {
    const cert = await lerPkcs12(PFX, SENHA);
    const id = montarDpsId({ municipalityIbge: "3170206", docType: "CNPJ", doc: "11222333000181", series: "1", number: 2 });
    const { xmlSemAssinatura, infDpsCanonico } = montarDpsXml({
      dpsId: id, environment: "homologacao", issueAt: "2026-12-22T10:00:00-03:00",
      series: "1", number: 2, competenceDate: "2026-12-22",
      issuer: {
        cnjp: "11222333000181", municipalRegistration: "12345", name: "RossFest Teste Ltda",
        addressStreet: "Av. Teste", addressNumber: "100", addressComplement: "", addressDistrict: "Centro",
        addressCity: "Uberlândia", addressState: "MG", addressZip: "38400000",
        municipalityIbge: "3170206", taxRegime: "SIMPLES_NACIONAL",
      },
      taker: {
        docType: "CPF", doc: "52998224725", name: "Cliente Teste", email: "",
        addressStreet: "Rua Cliente", addressNumber: "50", addressComplement: "", addressDistrict: "Bairro",
        addressCity: "Uberlândia", addressState: "MG", addressZip: "38400001", municipalityIbge: "3170206",
      },
      service: {
        serviceCode: "010101", municipalTaxCode: "", description: "Serviço de teste para validação do módulo fiscal",
        nbsCode: "118066300", incidenceMunicipalityIbge: "3170206", issRate: 5, withholdingIndicator: "nao",
        issqnTaxation: "1", approxTax: { fed: 0, est: 0, mun: 0 },
        ibscbs: { cst: "000", cClassTrib: "000001", cIndOp: "010106", bensMoveis: null },
      },
      amountCents: 100000,
    });
    const assinado = await assinarXml({
      xmlSemAssinatura, elementoCanonico: infDpsCanonico, namespace: NFSE_NAMESPACE,
      privateKeyPkcs8: cert.privateKeyPkcs8, certificateDer: cert.certificateDer,
    });
    assert.ok(assinado.includes("<Signature"));
    assert.ok(assinado.includes("<X509Certificate>"));
    assert.equal(await verificarXmlAssinado(assinado, NFSE_NAMESPACE), true);
    const adulterado = assinado.replace("<vServ>1000.00</vServ>", "<vServ>9999.00</vServ>");
    assert.equal(await verificarXmlAssinado(adulterado, NFSE_NAMESPACE), false);
  });

  it("pedido de cancelamento tem Id PRE + chave + evento e motivo/justificativa", () => {
    const { xmlSemAssinatura: xml, infEventoCanonico } = montarPedidoCancelamentoXml({
      accessKey: CHAVE_AUTH, eventId: `PRE${CHAVE_AUTH}101101`, cMotivo: "1",
      xMotivo: "Cancelamento por erro de emissão", issueAt: "2026-12-22T11:00:00-03:00", environment: "homologacao",
    });
    assert.equal(`PRE${CHAVE_AUTH}101101`.length, 59);
    assert.ok(xml.includes(`<chNFSe>${CHAVE_AUTH}</chNFSe>`));
    assert.ok(infEventoCanonico.includes("<cMotivo>1</cMotivo>"));
    assert.ok(infEventoCanonico.includes("<xMotivo>Cancelamento por erro de emissão</xMotivo>"));
  });
});

describe("3) certificado A1: leitura PKCS#12/PEM, cifra e isolamento", () => {
  it("lê PKCS#12 PBES2/AES e PEM; recusa senha errada", async () => {
    const cert = await lerPkcs12(PFX, SENHA);
    assert.ok(cert.privateKeyPkcs8.length > 100);
    assert.ok(cert.certificateDer.length > 100);
    assert.match(cert.subjectCn, /RossFest Teste Ltda/);
    assert.ok(await fingerprintSha256(cert.certificateDer));
    assert.ok(new Date(cert.validUntil).getTime() > Date.now());

    await assert.rejects(
      () => lerPkcs12(PFX, "senha-errada"),
      (e: any) => e instanceof ErroCertificado,
    );
    const pem = await interpretarCertificado(PEM, "");
    assert.match(pem.subjectCn, /RossFest Teste Ltda/);
    const info = lerX509(pem.certificateDer);
    assert.equal(info.subjectCn, pem.subjectCn);
    assert.ok(derParaPem(pem.certificateDer, "CERTIFICATE").includes("BEGIN CERTIFICATE"));
  });

  it("grava apenas material cifrado (sem senha/arquivo) e isola por empresa", async () => {
    const r = await salvarCertificado({ companyId: 1, userId: 1, arquivo: PFX, senha: SENHA, label: "Matriz" });
    assert.ok(r.ok, r.ok ? "" : r.erro);
    certificadoOk = true;
    const ativo = await certificadoAtivo(1);
    assert.ok(ativo);
    assert.equal(ativo!.situacao, "valido");

    const row = await getDb()
      .prepare(`SELECT * FROM fiscal_certificates WHERE company_id = 1 AND active = 1`)
      .first<any>();
    assert.ok(row);
    assert.ok(row.encrypted_private_key.startsWith("enc:v1:"));
    assert.ok(row.encrypted_certificate.startsWith("enc:v1:"));
    const bruto = JSON.stringify(row);
    assert.ok(!bruto.includes("BEGIN PRIVATE KEY"));
    assert.ok(!bruto.includes(SENHA));
    // Chave privada em claro (PEM) não pode aparecer no banco.
    const pemKey = new TextDecoder().decode(new Uint8Array(fs.readFileSync(path.join(FIX, "key.pem"))));
    assert.ok(!bruto.includes(pemKey.split("\n")[1]));

    // Empresa 2 não enxerga nem usa o certificado da empresa 1.
    assert.equal(await certificadoAtivo(2), null);
    await assert.rejects(() => obterMaterialAssinatura(2), (e: any) => e instanceof ErroCertificado);
    const m1 = await obterMaterialAssinatura(1);
    assert.ok(m1.privateKeyPkcs8.length > 100);
    // Metadados públicos nunca expõem material sensível.
    assert.equal((ativo as any).encrypted_private_key, undefined);
    assert.equal((ativo as any).privateKeyPkcs8, undefined);
  });

  it("substituir certificado desativa o anterior; remover deixa empresa sem certificado", async () => {
    const r = await salvarCertificado({ companyId: 1, userId: 1, arquivo: PEM, senha: "", label: "Novo" });
    assert.ok(r.ok, r.ok ? "" : r.erro);
    const total = await getDb()
      .prepare(`SELECT COUNT(*) AS n FROM fiscal_certificates WHERE company_id = 1 AND active = 1`)
      .first<{ n: number }>();
    assert.equal(Number(total?.n), 1);
    const todos = await getDb()
      .prepare(`SELECT COUNT(*) AS n FROM fiscal_certificates WHERE company_id = 1`)
      .first<{ n: number }>();
    assert.equal(Number(todos?.n), 2);
    await removerCertificadoAtivo(1);
    assert.equal(await certificadoAtivo(1), null);
    // Restaura um certificado ativo para os testes de emissão.
    const de_novo = await salvarCertificado({ companyId: 1, userId: 1, arquivo: PFX, senha: SENHA, label: "Matriz" });
    assert.ok(de_novo.ok);
  });
});

describe("4) interpretação de respostas oficiais (parser)", () => {
  it("só considera autorizada com HTTP 2xx E chave de 50 dígitos", () => {
    const ok = interpretarRespostaAutorizacao({
      status: 200, contentType: "application/xml",
      body: `<retDPS><chaveAcesso>${CHAVE_AUTH}</chaveAcesso><nNFSe>10</nNFSe><nProt>P1</nProt></retDPS>`,
    });
    assert.equal(ok.situacao, "autorizada");
    // Chave alfanumérica (padrão real do ambiente nacional, 50 caracteres).
    const alfa = "317020622402262110001610000000000001261200001A3MB3";
    assert.equal(alfa.length, 50);
    const comJson = interpretarRespostaAutorizacao({
      status: 201, contentType: "application/json", chaveAcesso: alfa,
      body: "<NFSe><nNFSe>77</nNFSe><nDFSe>DF-77</nDFSe></NFSe>",
    });
    assert.equal(comJson.situacao, "autorizada");
    assert.equal(comJson.situacao === "autorizada" && comJson.accessKey, alfa);
    const erroJson = interpretarRespostaAutorizacao({
      status: 400, contentType: "application/json",
      body: JSON.stringify({ erros: [{ Codigo: "E0008", Descricao: "dhEmi maior que dhProc" }] }),
    });
    assert.equal(erroJson.situacao, "rejeitada");
    assert.equal(erroJson.situacao === "rejeitada" && erroJson.code, "E0008");
    assert.ok(erroJson.situacao === "rejeitada" && erroJson.message.includes("dhEmi maior que dhProc"));

    const semChave = interpretarRespostaAutorizacao({ status: 200, contentType: "application/xml", body: "<retDPS><msg>em processamento</msg></retDPS>" });
    assert.equal(semChave.situacao, "indefinida");

    const erroComNumero = interpretarRespostaAutorizacao({
      status: 500, contentType: "application/xml",
      body: `<erro><cStat>E99</cStat><xMotivo>falha</xMotivo><id>${CHAVE_AUTH}</id></erro>`,
    });
    assert.equal(erroComNumero.situacao, "rejeitada");
  });

  it("consulta, DPS e evento só confirmam o que a resposta diz", () => {
    const cancelada = interpretarRespostaConsultaNfse({
      status: 200, contentType: "application/xml",
      body: `<retNFSe><chNFSe>${CHAVE_AUTH}</chNFSe><tpNFSe>2</tpNFSe></retNFSe>`,
    });
    assert.equal(cancelada.status, "cancelada");
    const indisp = interpretarRespostaConsultaNfse({ status: 503, contentType: "text/html", body: "fora do ar" });
    assert.equal(indisp.status, "indefinida");
    assert.equal(interpretarRespostaDps({ status: 404, contentType: "application/xml", body: "" }).situacao, "nao_gerada");
    assert.equal(
      interpretarRespostaDps({ status: 200, contentType: "application/xml", body: `<r><chaveAcesso>${CHAVE_AUTH}</chaveAcesso></r>` }).situacao,
      "autorizada",
    );
    const rejeitado = interpretarRespostaEvento({
      status: 200, contentType: "application/xml", body: "<retEvento><cStat>999</cStat><xMotivo>negado</xMotivo></retEvento>",
    });
    assert.equal(rejeitado.ok, false);
    const aceito = interpretarRespostaEvento({
      status: 200, contentType: "application/xml", body: "<retEvento><cStat>135</cStat><xMotivo>ok</xMotivo><nProt>P9</nProt></retEvento>",
    });
    assert.equal(aceito.ok, true);
  });
});

describe("5) emissão: autorização oficial, idempotência, timeout e isolamento", () => {
  /** Resposta JSON do contrato real da Sefin (POST /nfse). */
  async function respostaNfse(chave: string, xml: string, status = 201): Promise<Response> {
    return new Response(
      JSON.stringify({
        tipoAmbiente: 2, versaoAplicativo: "teste", dataHoraProcessamento: "2026-12-22T10:00:00-03:00",
        idDps: "NFS-teste", chaveAcesso: chave, nfseXmlGZipB64: await gzipBase64(xml),
      }),
      { status, headers: { "Content-Type": "application/json" } },
    );
  }
  async function respostaEvento(xml: string, status = 200): Promise<Response> {
    return new Response(
      JSON.stringify({ eventoXmlGZipB64: await gzipBase64(xml) }),
      { status, headers: { "Content-Type": "application/json" } },
    );
  }
  const respostaJson = (obj: unknown, status = 200) =>
    new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });

  type Chamada = { url: string; init?: RequestInit };
  let chamadas: Chamada[] = [];
  let responder: (url: string, init?: RequestInit) => Promise<Response>;
  const fakeFetch: FetchNfse = async (url, init) => {
    chamadas.push({ url, init });
    return await responder(url, init);
  };
  const deps = () => ({ fetchImpl: fakeFetch, baseUrl: BASE });
  const servicoId = async () => {
    const r = await getDb().prepare(`SELECT id FROM fiscal_service_configs WHERE company_id = 1`).first<{ id: number }>();
    return Number(r!.id);
  };
  let emissaoAutorizadaId = 0;
  let emissaoReconhecidaId = 0;

  function entrada(tok: string, extra: Record<string, any> = {}) {
    return {
      companyId: 1, userId: 1, idempotencyKey: tok, sourceType: "manual" as const,
      serviceConfigId: 0, taker: TOMADOR as any, amountCents: 100000,
      competenceDate: "2026-12-22", description: "", ...extra,
    };
  }

  it("sem transporte mTLS configurado o serviço falha fechado (nada é enviado)", async () => {
    const r = await emitirNfse(entrada(`FS-1-failclosed-${Date.now()}`));
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.situacao, "bloqueada");
  });

  it("autorização oficial cria a NFS-e, XML assinado e DANFSe", async () => {
    chamadas = [];
    responder = async () =>
      respostaNfse(
        CHAVE_AUTH,
        `<NFSe><nNFSe>9001</nNFSe><nDFSe>PROT-9001</nDFSe><dhProc>2026-12-22T10:00:00-03:00</dhProc><vISSQN>50.00</vISSQN></NFSe>`,
      );
    const r = await emitirNfse(entrada("FS-1-auth-0001", { serviceConfigId: await servicoId() }), deps());
    assert.equal(r.ok, true);
    assert.equal(r.ok && r.situacao, "autorizada");
    if (!r.ok || r.situacao !== "autorizada") return;
    emissaoAutorizadaId = r.nfseId;
    assert.equal(r.accessKey, CHAVE_AUTH);
    assert.equal(r.number, "9001");
    assert.equal(chamadas.length, 1);
    assert.ok(chamadas[0].url.startsWith(`${BASE}/nfse`));
    const enviado = JSON.parse(String(chamadas[0].init?.body ?? "{}"));
    assert.equal(typeof enviado.dpsXmlGZipB64, "string");
    const xmlEnviado = await gunzipBase64(enviado.dpsXmlGZipB64);
    assert.ok(xmlEnviado.includes("<Signature"));
    assert.ok(xmlEnviado.includes("<DPS"));
    assert.match(String((chamadas[0].init?.headers as Record<string, string>)?.["Content-Type"] ?? ""), /application\/json/);

    const nfse = await obterNotaFiscal(1, r.nfseId);
    assert.equal(nfse.status, "autorizada");
    assert.equal(nfse.iss_amount_cents, 5000);

    const dps = await obterDpsFiscal(1, r.dpsId);
    assert.equal(dps.status, "autorizada");
    assert.equal(await verificarXmlAssinado(dps.request_xml, NFSE_NAMESPACE), true);

    const pdf = await obterArquivoFiscal(1, nfse.danfse_file_id);
    assert.ok(pdf);
    assert.equal(pdf!.mime, "application/pdf");
    assert.equal(new TextDecoder().decode(pdf!.data.slice(0, 5)), "%PDF-");
    const xml = await obterArquivoFiscal(1, nfse.xml_file_id);
    assert.ok(xml);
    assert.ok(new TextDecoder().decode(xml!.data).includes("<DPS"));

    // Outra empresa NÃO enxerga a nota nem os arquivos.
    assert.equal(await obterNotaFiscal(2, r.nfseId), null);
    assert.equal(await obterArquivoFiscal(2, nfse.danfse_file_id), null);
    assert.equal(await obterArquivoFiscal(2, nfse.xml_file_id), null);
    assert.equal((await listarNotasFiscais(2)).length, 0);
    assert.equal((await consultarNfse({ companyId: 2, userId: 2, nfseId: r.nfseId }, deps())).ok, false);
    assert.ok((await listarEventosFiscais(1, r.dpsId)).some((e) => e.type === "autorizacao"));
    assert.ok((await listarOperacoesFiscais(1)).some((o) => o.operation === "emitir" && o.status === "ok"));
  });

  it("repetição da mesma emissão (idempotência) não envia outra DPS", async () => {
    const antes = chamadas.length;
    const r = await emitirNfse(
      entrada("FS-1-auth-0001", { serviceConfigId: await servicoId(), amountCents: 100000 }),
      deps(),
    );
    assert.equal(r.ok, true);
    if (r.ok && r.situacao === "autorizada") {
      assert.equal(r.nfseId, emissaoAutorizadaId);
      assert.equal(r.accessKey, CHAVE_AUTH);
    }
    assert.equal(chamadas.length, antes, "não pode chamar o ambiente nacional de novo");
    const total = await getDb()
      .prepare(`SELECT COUNT(*) AS n FROM fiscal_dps WHERE company_id = 1 AND idempotency_key = 'FS-1-auth-0001'`)
      .first<{ n: number }>();
    assert.equal(Number(total?.n), 1);
  });

  it("timeout NÃO autoriza: fica em processando e não duplica no reenvio", async () => {
    chamadas = [];
    responder = async () => {
      throw new Error("network timeout simulado");
    };
    const tok = "FS-1-timeout-0002";
    const r = await emitirNfse(entrada(tok, { serviceConfigId: await servicoId(), taker: { ...TOMADOR, doc: "11144477735" } }), deps());
    assert.equal(r.ok, true);
    assert.equal(r.ok && r.situacao, "processando");
    if (!r.ok || r.situacao !== "processando") return;
    const dpsId = r.dpsId;
    const dps = await obterDpsFiscal(1, dpsId);
    assert.equal(dps.status, "processando");
    const nfses = await getDb()
      .prepare(`SELECT COUNT(*) AS n FROM fiscal_nfse WHERE company_id = 1 AND dps_id = ?`)
      .bind(dpsId)
      .first<{ n: number }>();
    assert.equal(Number(nfses?.n), 0, "timeout não pode criar NFS-e");

    const chamadasAntes = chamadas.length;
    const r2 = await emitirNfse(entrada(tok, { serviceConfigId: await servicoId(), taker: { ...TOMADOR, doc: "11144477735" } }), deps());
    assert.equal(r2.ok, true);
    assert.equal(r2.ok && r2.situacao, "processando");
    assert.equal(chamadas.length, chamadasAntes, "reenvio do mesmo token não pode enviar de novo");

    // Reconciliação oficial: consulta DPS e depois a NFS-e pela chave.
    responder = async (url) => {
      if (url.includes("/dps/")) {
        return respostaJson({ tipoAmbiente: 2, idDps: "NFS-recon", chaveAcesso: CHAVE_RECON }, 200);
      }
      return respostaJson(
        {
          chaveAcesso: CHAVE_RECON,
          nfseXmlGZipB64: await gzipBase64(
            `<NFSe><chNFSe>${CHAVE_RECON}</chNFSe><nNFSe>9002</nNFSe><nDFSe>PROT-9002</nDFSe><dhProc>2026-12-22T10:10:00-03:00</dhProc><tpNFSe>1</tpNFSe></NFSe>`,
          ),
        },
        200,
      );
    };
    const c = await consultarDps({ companyId: 1, userId: 1, dpsId }, deps());
    assert.ok(c.ok, c.ok ? "" : c.erro);
    const dpsFinal = await obterDpsFiscal(1, dpsId);
    assert.equal(dpsFinal.status, "autorizada");
    const nfse = await getDb()
      .prepare(`SELECT * FROM fiscal_nfse WHERE company_id = 1 AND dps_id = ?`)
      .bind(dpsId)
      .first<any>();
    assert.ok(nfse);
    assert.equal(nfse.access_key, CHAVE_RECON);
    emissaoReconhecidaId = nfse.id;

    // Consulta da NFS-e autorizada continua autorizada.
    const cn = await consultarNfse({ companyId: 1, userId: 1, nfseId: nfse.id }, deps());
    assert.ok(cn.ok);
    assert.equal((await obterNotaFiscal(1, nfse.id)).status, "autorizada");
  });

  it("rejeição oficial não cria NFS-e e registra o motivo", async () => {
    responder = async () =>
      respostaJson({ erros: [{ Codigo: "E123", Descricao: "Rejeição simulada de teste" }] }, 400);
    const tok = "FS-1-rejeicao-0003";
    const r = await emitirNfse(entrada(tok, { serviceConfigId: await servicoId(), taker: { ...TOMADOR, doc: "11144477735" } }), deps());
    assert.equal(r.ok, false);
    if (!r.ok) {
      assert.equal(r.situacao, "rejeitada");
      assert.equal(r.code, "E123");
      assert.ok(r.dpsId);
      const n = await getDb()
        .prepare(`SELECT COUNT(*) AS n FROM fiscal_nfse WHERE company_id = 1 AND dps_id = ?`)
        .bind(r.dpsId)
        .first<{ n: number }>();
      assert.equal(Number(n?.n), 0);
      const nova = await emitirNfse(entrada(tok, { serviceConfigId: await servicoId(), taker: { ...TOMADOR, doc: "11144477735" } }), deps());
      assert.equal(nova.ok, false);
    }
  });

  it("isolamento na emissão: empresa 2 não usa configuração nem serviço da empresa 1", async () => {
    const servicoDe1 = await servicoId();
    const r = await emitirNfse(
      entrada("FS-2-isolamento-0004", { companyId: 2, userId: 2, serviceConfigId: servicoDe1 }),
      deps(),
    );
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.situacao, "bloqueada");
    // Mesmo com configuração fiscal própria, o serviço da empresa 1 não é aceito.
    const cfg2 = await salvarConfigFiscal(2, {
      ...EMPRESA, legalName: "Empresa B Ltda", cnpj: "45.723.174/0001-10", emissionEnabled: true,
    });
    assert.ok(cfg2.ok);
    const r2 = await emitirNfse(
      entrada("FS-2-isolamento-0005", { companyId: 2, userId: 2, serviceConfigId: servicoDe1 }),
      deps(),
    );
    assert.equal(r2.ok, false);
    if (!r2.ok) assert.ok(r2.erro.includes("Serviço fiscal"));
  });

  it("cancelamento só muda o status com confirmação oficial", async () => {
    assert.ok(emissaoAutorizadaId > 0 && emissaoReconhecidaId > 0);
    responder = async () =>
      respostaJson({ erros: [{ Codigo: "E999", Descricao: "Serviço indisponível (simulado no teste)" }] }, 503);
    const falha = await cancelarNfse(
      { companyId: 1, userId: 1, nfseId: emissaoReconhecidaId, cMotivo: "1", xMotivo: "Teste de recusa" },
      deps(),
    );
    assert.equal(falha.ok, false);
    assert.equal((await obterNotaFiscal(1, emissaoReconhecidaId)).status, "autorizada");

    responder = async () =>
      respostaEvento("<evento><cStat>135</cStat><xMotivo>Evento registrado</xMotivo><nProt>PROT-EV-1</nProt></evento>");
    const ok = await cancelarNfse(
      { companyId: 1, userId: 1, nfseId: emissaoAutorizadaId, cMotivo: "1", xMotivo: "Cancelamento por erro de emissão" },
      deps(),
    );
    assert.ok(ok.ok, ok.ok ? "" : ok.erro);
    const nota = await obterNotaFiscal(1, emissaoAutorizadaId);
    assert.equal(nota.status, "cancelada");
    assert.equal(nota.cancellation_code, "1");
    // DANFSe pós-cancelamento é regerado e marcado como cancelado.
    const pdf = await obterArquivoFiscal(1, nota.danfse_file_id);
    assert.ok(pdf && new TextDecoder().decode(pdf.data.slice(0, 5)) === "%PDF-");
    // Cancelar de novo ou por outra empresa é recusado.
    const repetido = await cancelarNfse(
      { companyId: 1, userId: 1, nfseId: emissaoAutorizadaId, cMotivo: "1", xMotivo: "Tentativa repetida" },
      deps(),
    );
    assert.equal(repetido.ok, false);
    const outraEmpresa = await cancelarNfse(
      { companyId: 2, userId: 2, nfseId: emissaoReconhecidaId, cMotivo: "1", xMotivo: "Tentativa indevida" },
      deps(),
    );
    assert.equal(outraEmpresa.ok, false);
    assert.equal((await obterNotaFiscal(1, emissaoReconhecidaId)).status, "autorizada");
  });

  it("motivo de cancelamento fora da lista e justificativa curta são recusados", async () => {
    const r1 = await cancelarNfse(
      { companyId: 1, userId: 1, nfseId: emissaoReconhecidaId, cMotivo: "7", xMotivo: "Justificativa válida" },
      deps(),
    );
    assert.equal(r1.ok, false);
    const r2 = await cancelarNfse(
      { companyId: 1, userId: 1, nfseId: emissaoReconhecidaId, cMotivo: "1", xMotivo: "abc" },
      deps(),
    );
    assert.equal(r2.ok, false);
  });
});

describe("6) integração Reservas ↔ NFS-e", () => {
  const RESERVA_ID = 701;
  const RESERVA_OUTRA_EMPRESA = 702;
  const CLIENTE_ID = 501;
  const SERVICO_TAXAVEL = 601;
  const SERVICO_NAO_INCIDENCIA = 602;

  function chaveReserva(sufixo: string): string {
    const base = "3170206" + "2" + "11222333000181" + "0".repeat(23) + sufixo.padStart(5, "0");
    assert.equal(base.length, 50);
    return base;
  }
  const CHAVE_RES_1 = chaveReserva("30001");
  const CHAVE_RES_2 = chaveReserva("30002");
  const CHAVE_MANUAL = chaveReserva("30003");

  async function respostaNfse(chave: string, xml: string, status = 201): Promise<Response> {
    return new Response(
      JSON.stringify({
        tipoAmbiente: 2, versaoAplicativo: "teste", dataHoraProcessamento: "2026-12-20T10:00:00-03:00",
        idDps: "NFS-teste", chaveAcesso: chave, nfseXmlGZipB64: await gzipBase64(xml),
      }),
      { status, headers: { "Content-Type": "application/json" } },
    );
  }
  let chamadas = 0;
  let responder: (url: string, init?: RequestInit) => Promise<Response>;
  const fakeFetch: FetchNfse = async (url, init) => {
    chamadas++;
    return await responder(url, init);
  };
  const deps = () => ({ fetchImpl: fakeFetch, baseUrl: BASE });
  const servicoId = async (nome = "Serviço de teste") => {
    const r = await getDb()
      .prepare(`SELECT id FROM fiscal_service_configs WHERE company_id = 1 AND name = ?`)
      .bind(nome)
      .first<{ id: number }>();
    return Number(r!.id);
  };

  before(async () => {
    await run(
      `INSERT OR IGNORE INTO customers (id, name, doc, phone, whatsapp, email, address, district, city, zip, company_id)
       VALUES (?, 'Cliente Reserva Ltda', '529.982.247-25', '34988887777', '34988887777', 'cliente@reserva.test',
               'Rua das Flores, 250', 'Centro', 'Uberlândia', '38400-000', 1)`,
      [CLIENTE_ID],
    );
    await run(
      `INSERT OR IGNORE INTO customers (id, name, doc, email, address, district, city, zip, company_id)
       VALUES (503, 'Cliente Outra Empresa', '52998224725', 'outra@empresa.test', 'Rua B, 10', 'Centro', 'Uberlândia', '38400000', 2)`,
    );
    await run(
      `INSERT OR IGNORE INTO products (id, code, name, kind, company_id) VALUES (601, 'MESA-RES', 'Mesa Redonda', 'simples', 1)`,
    );
    await run(
      `INSERT OR IGNORE INTO reservations
        (id, number, customer_id, status, event_date, delivery_at, pickup_at, address, district, city,
         needs_delivery, needs_pickup, needs_assembly, needs_disassembly,
         items_cents, freight_cents, assembly_cents, disassembly_cents, other_cents, discount_cents, total_cents, company_id)
       VALUES (?, 'RES-701', ?, 'confirmada', '2026-12-20', '2026-12-20T08:00', '2026-12-21T18:00',
               'Rua das Flores, 250', 'Centro', 'Uberlândia', 1, 1, 1, 0,
               100000, 15000, 20000, 0, 5000, 10000, 130000, 1)`,
      [RESERVA_ID, CLIENTE_ID],
    );
    await run(
      `INSERT OR IGNORE INTO reservation_items (reservation_id, product_id, qty, unit_price_cents, discount_cents, subtotal_cents, company_id)
       VALUES (?, 601, 2, 50000, 0, 100000, 1)`,
      [RESERVA_ID],
    );
    await run(
      `INSERT OR IGNORE INTO reservations
        (id, number, customer_id, status, event_date, delivery_at, pickup_at, items_cents, total_cents, company_id)
       VALUES (?, 'RES-702', 503, 'confirmada', '2026-12-22', '2026-12-22T08:00', '2026-12-23T18:00', 40000, 40000, 2)`,
      [RESERVA_OUTRA_EMPRESA],
    );
    const srv = await salvarServicoFiscal(1, null, {
      name: "Locação de bens móveis",
      serviceCode: "990401",
      description: "Locação de mesas e cadeiras",
      municipalTaxCode: "",
      issRate: "0",
      incidenceMunicipalityIbge: "3170206",
      withholdingIndicator: "nao",
      nbsCode: "111023000",
      issqnTaxation: "4",
      ibscbsCst: "000",
      ibscbsCClassTrib: "000001",
      ibscbsCIndOp: "010106",
      ibscbsNcm: "94036000",
      ibscbsNcmDesc: "Mesas e cadeiras",
      ibscbsNcmQty: "1",
      approxTaxFed: "0",
      approxTaxEst: "0",
      approxTaxMun: "0",
    });
    assert.ok(srv.ok, srv.ok ? "" : srv.erro);
    void SERVICO_TAXAVEL;
    void SERVICO_NAO_INCIDENCIA;
  });

  it("busca reserva por número, nome do cliente e CPF/CNPJ (com máscara), isolada por empresa", async () => {
    const porNumero = await buscarReservasParaVinculo(1, "RES-701");
    assert.equal(porNumero.length, 1);
    assert.equal(porNumero[0].id, RESERVA_ID);
    assert.equal(porNumero[0].customer_name, "Cliente Reserva Ltda");
    assert.equal(Number(porNumero[0].total_cents), 130000);
    assert.equal(porNumero[0].status, "confirmada");

    const porNome = await buscarReservasParaVinculo(1, "cliente reserva");
    assert.ok(porNome.some((r) => Number(r.id) === RESERVA_ID));

    const porDoc = await buscarReservasParaVinculo(1, "529.982.247-25");
    assert.ok(porDoc.some((r) => Number(r.id) === RESERVA_ID));

    const porDigitos = await buscarReservasParaVinculo(1, "52998224725");
    assert.ok(porDigitos.some((r) => Number(r.id) === RESERVA_ID));

    const outraEmpresa = await buscarReservasParaVinculo(2, "RES-701");
    assert.equal(outraEmpresa.length, 0);
    const semTermo = await buscarReservasParaVinculo(1, "   ");
    assert.equal(semTermo.length, 0);
  });

  it("pré-preenchimento carrega tomador, itens e valores separados (locação, frete, montagem, desconto)", async () => {
    const p = await prefillReservaParaEmissao(1, RESERVA_ID);
    assert.ok(p);
    assert.equal(p!.reserva.number, "RES-701");
    assert.equal(p!.tomador.name, "Cliente Reserva Ltda");
    assert.equal(p!.tomador.doc, "529.982.247-25");
    assert.equal(p!.tomador.email, "cliente@reserva.test");
    assert.equal(p!.tomador.phone, "34988887777");
    assert.equal(p!.tomador.street, "Rua das Flores");
    assert.equal(p!.tomador.number, "250");
    assert.equal(p!.tomador.district, "Centro");
    assert.equal(p!.tomador.city, "Uberlândia");
    assert.equal(p!.tomador.state, "MG");
    assert.equal(p!.tomador.zip, "38400-000");
    assert.equal(p!.tomador.municipality_ibge, "3170206");
    assert.equal(p!.itens.length, 1);
    assert.equal(p!.itens[0].qty, 2);
    assert.equal(p!.itens[0].product_name, "Mesa Redonda");
    assert.equal(p!.itens[0].unit_price_cents, 50000);
    assert.equal(p!.itens[0].subtotal_cents, 100000);
    assert.equal(p!.reserva.total_cents, 130000);
    assert.equal(p!.componentes.find((c) => c.key === "itens")?.value_cents, 100000);
    assert.equal(p!.componentes.find((c) => c.key === "frete")?.value_cents, 15000);
    assert.equal(p!.componentes.find((c) => c.key === "montagem")?.value_cents, 20000);
    assert.equal(p!.componentes.find((c) => c.key === "outros")?.value_cents, 5000);
    assert.equal(p!.componentes.find((c) => c.key === "desconto")?.kind, "desconto");
    assert.equal(p!.componentes.find((c) => c.key === "desconto")?.value_cents, 10000);
    assert.ok(p!.descricao.includes("RES-701"));
    assert.ok(p!.descricao.includes("2x Mesa Redonda"));
    assert.ok(p!.descricao.includes("Frete"));
    assert.ok(p!.descricao.includes("Desconto"));
    // Isolamento: reserva de outra empresa não é carregada.
    assert.equal(await prefillReservaParaEmissao(1, RESERVA_OUTRA_EMPRESA), null);
    assert.equal(await prefillReservaParaEmissao(2, RESERVA_ID), null);
  });

  it("não presume tributação: componentes separados, sugestão só para não incidência, desconto e deduções limitados", () => {
    const componentes = montarComponentesValores({
      items_cents: 100000, freight_cents: 15000, assembly_cents: 20000, discount_cents: 10000, total_cents: 125000,
    });
    assert.deepEqual(componentes.map((c) => c.key), ["itens", "frete", "montagem", "desconto"]);
    // Serviço tributável: nada é selecionado automaticamente.
    assert.deepEqual(sugestaoComponentesFiscais(componentes, "1"), []);
    // Locação pura (não incidência): sugere itens + desconto, nunca frete/serviço.
    assert.deepEqual(sugestaoComponentesFiscais(componentes, "4"), ["itens", "desconto"]);
    assert.equal(somarComponentesSelecionados(componentes, ["itens"]), 100000);
    assert.equal(somarComponentesSelecionados(componentes, ["itens", "montagem"]), 120000);
    assert.equal(somarComponentesSelecionados(componentes, ["itens", "montagem", "desconto"]), 110000);
    assert.equal(somarComponentesSelecionados(componentes, ["desconto"]), 0);

    const valores = calcularValoresFiscais({ amountCents: 110000, deductionsCents: 10000, issRate: 5, issqnTaxation: "1" });
    assert.equal(valores.baseCents, 100000);
    assert.equal(valores.issAmountCents, 5000);
    const naoIncide = calcularValoresFiscais({ amountCents: 100000, deductionsCents: 0, issRate: 5, issqnTaxation: "4" });
    assert.equal(naoIncide.issAmountCents, 0);
    const excesso = calcularValoresFiscais({ amountCents: 1000, deductionsCents: 5000, issRate: 5, issqnTaxation: "1" });
    assert.equal(excesso.deductionsCents, 1000);
    assert.equal(excesso.baseCents, 0);

    assert.deepEqual(separarEnderecoNumero("Rua Sem Numero"), { street: "Rua Sem Numero", number: "" });
    assert.deepEqual(separarEnderecoNumero("Av. Brasil, 1230"), { street: "Av. Brasil", number: "1230" });
    const desc = montarDescricaoFiscal({
      reserva: { number: "RES-1", event_date: "2026-12-20", freight_cents: 100, discount_cents: 50, total_cents: 1050 },
      itens: [{ qty: 3, product_name: "Cadeira" }],
    });
    assert.ok(desc.includes("3x Cadeira"));
    assert.ok(desc.includes("Frete"));
    const prefill = montarPrefillReserva({ reserva: { id: 1, number: "RES-1", total_cents: 100 }, itens: [] });
    assert.equal(prefill.tomador.street, "");
  });

  it("emite NFS-e diretamente da reserva, vincula nota/DPS e preserva a reserva e o cliente", async () => {
    const p = (await prefillReservaParaEmissao(1, RESERVA_ID))!;
    const servico = await servicoId("Serviço de teste");
    const tomador = {
      doc: p.tomador.doc,
      name: p.tomador.name,
      email: p.tomador.email,
      phone: p.tomador.phone,
      addressStreet: p.tomador.street,
      addressNumber: p.tomador.number,
      addressComplement: p.tomador.complement,
      addressDistrict: p.tomador.district,
      addressCity: p.tomador.city,
      addressState: p.tomador.state,
      addressZip: p.tomador.zip,
      municipalityIbge: p.tomador.municipality_ibge,
    };
    const antesReserva = await getDb().prepare(`SELECT * FROM reservations WHERE id = ?`).bind(RESERVA_ID).first<any>();
    const antesCliente = await getDb().prepare(`SELECT * FROM customers WHERE id = ?`).bind(CLIENTE_ID).first<any>();

    chamadas = 0;
    responder = async () =>
      respostaNfse(
        CHAVE_RES_1,
        `<NFSe><nNFSe>7001</nNFSe><nDFSe>PROT-7001</nDFSe><dhProc>2026-12-20T10:00:00-03:00</dhProc><vISSQN>50.00</vISSQN></NFSe>`,
      );
    const r = await emitirNfse(
      {
        companyId: 1,
        userId: 1,
        idempotencyKey: "FS-1-res-emissao-0001",
        sourceType: "reservation",
        sourceId: RESERVA_ID,
        serviceConfigId: servico,
        taker: tomador as any,
        amountCents: 110000,
        deductionsCents: 10000,
        issRate: "5",
        withholdingIndicator: "nao",
        serviceCode: "010101",
        competenceDate: "2026-12-20",
        description: p.descricao,
      },
      deps(),
    );
    assert.equal(r.ok, true);
    assert.equal(r.ok && r.situacao, "autorizada");
    assert.equal(chamadas, 1);
    if (!r.ok || r.situacao !== "autorizada") return;

    const dps = await obterDpsFiscal(1, r.dpsId);
    assert.equal(dps.source_type, "reservation");
    assert.equal(dps.source_id, RESERVA_ID);
    assert.equal(dps.deductions_cents, 10000);
    assert.equal(dps.tax_base_cents, 100000);
    assert.equal(dps.iss_amount_cents, 5000);
    assert.equal(dps.amount_cents, 110000);
    assert.equal(dps.iss_rate, 5);

    const nota = await getDb().prepare(`SELECT * FROM fiscal_nfse WHERE id = ?`).bind(r.nfseId).first<any>();
    assert.equal(nota.reservation_id, RESERVA_ID);
    assert.equal(nota.number, "7001");
    assert.equal(nota.iss_amount_cents, 5000);
    assert.equal(nota.status, "autorizada");

    const notas = await listarNotasDaReserva(1, RESERVA_ID);
    assert.equal(notas.length, 1);
    assert.equal(notas[0].number, "7001");
    assert.equal((await listarNotasDaReserva(2, RESERVA_ID)).length, 0);

    const arquivos = await listarArquivosDaNota(1, r.nfseId);
    const pdf = arquivos.find((a) => a.kind === "danfse");
    const xml = arquivos.find((a) => a.kind === "xml");
    assert.ok(pdf && xml);
    assert.ok(await obterArquivoFiscal(1, pdf!.file_id));
    assert.ok(await obterArquivoFiscal(1, xml!.file_id));
    assert.equal(await obterArquivoFiscal(2, pdf!.file_id), null);

    // Alterações fiscais não tocam reserva nem cliente.
    const depoisReserva = await getDb().prepare(`SELECT * FROM reservations WHERE id = ?`).bind(RESERVA_ID).first<any>();
    const depoisCliente = await getDb().prepare(`SELECT * FROM customers WHERE id = ?`).bind(CLIENTE_ID).first<any>();
    assert.deepEqual(depoisReserva, antesReserva);
    assert.deepEqual(depoisCliente, antesCliente);

    // Idempotência: repetir o mesmo envio não cria outra DPS/nota nem chama a SEFIN.
    const repetida = await emitirNfse(
      {
        companyId: 1, userId: 1, idempotencyKey: "FS-1-res-emissao-0001",
        sourceType: "reservation", sourceId: RESERVA_ID, serviceConfigId: servico,
        taker: tomador as any, amountCents: 110000, deductionsCents: 10000, issRate: "5",
        withholdingIndicator: "nao", serviceCode: "010101", competenceDate: "2026-12-20", description: p.descricao,
      },
      deps(),
    );
    assert.equal(repetida.ok, true);
    if (repetida.ok && repetida.situacao === "autorizada") assert.equal(repetida.nfseId, r.nfseId);
    assert.equal(chamadas, 1);
    assert.equal((await listarNotasDaReserva(1, RESERVA_ID)).length, 1);
  });

  it("avisa/confirma emissão adicional na mesma reserva e persiste os dados fiscais revisados sem mudar a reserva", async () => {
    const servico = await servicoId("Serviço de teste");
    const antes = await getDb().prepare(`SELECT * FROM reservations WHERE id = ?`).bind(RESERVA_ID).first<any>();

    // Já existe NFS-e autorizada: sem confirmação expressa fica bloqueada.
    chamadas = 0;
    const bloqueada = await emitirNfse(
      {
        companyId: 1, userId: 1, idempotencyKey: "FS-1-res-adicional-0002",
        sourceType: "reservation", sourceId: RESERVA_ID, serviceConfigId: servico,
        amountCents: 15000, deductionsCents: 5000, competenceDate: "2026-12-20",
        description: "Serviço de montagem e frete", taker: TOMADOR as any,
      },
      deps(),
    );
    assert.equal(bloqueada.ok, false);
    if (!bloqueada.ok) assert.match(bloqueada.erro, /já possui NFS-e autorizada/i);
    assert.equal(chamadas, 0);

    // Com confirmação expressa, a emissão adicional é permitida e usa os valores editados.
    let xmlEnviado = "";
    responder = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      xmlEnviado = await gunzipBase64(body.dpsXmlGZipB64);
      return respostaNfse(
        CHAVE_RES_2,
        `<NFSe><nNFSe>7002</nNFSe><nDFSe>PROT-7002</nDFSe><dhProc>2026-12-20T11:00:00-03:00</dhProc></NFSe>`,
      );
    };
    const r = await emitirNfse(
      {
        companyId: 1, userId: 1, idempotencyKey: "FS-1-res-adicional-0002",
        sourceType: "reservation", sourceId: RESERVA_ID, serviceConfigId: servico,
        amountCents: 15000, deductionsCents: 5000, issRate: "2.5", withholdingIndicator: "sim",
        serviceCode: "010101", competenceDate: "2026-12-20",
        description: "Serviço de montagem e frete", taker: TOMADOR as any, permitirAdicional: true,
      },
      deps(),
    );
    assert.equal(r.ok, true);
    assert.equal(r.ok && r.situacao, "autorizada");
    assert.ok(xmlEnviado.includes("<vServ>150.00</vServ>"));
    assert.ok(xmlEnviado.includes("<xDescServ>Serviço de montagem e frete</xDescServ>"));
    assert.ok(xmlEnviado.includes("<tpRetISSQN>2</tpRetISSQN>"));
    if (r.ok && r.situacao === "autorizada") {
      const dps = await obterDpsFiscal(1, r.dpsId);
      assert.equal(dps.deductions_cents, 5000);
      assert.equal(dps.tax_base_cents, 10000);
      assert.equal(dps.iss_amount_cents, 250);
      assert.equal(dps.withholding, "sim");
      const nota = await obterNotaFiscal(1, r.nfseId);
      assert.equal(nota.reservation_id, RESERVA_ID);
      assert.equal(nota.iss_amount_cents, 250);
    }
    const notas = await listarNotasDaReserva(1, RESERVA_ID);
    assert.equal(notas.length, 2);
    assert.deepEqual(notas.map((n) => n.number).sort(), ["7001", "7002"]);
    const depois = await getDb().prepare(`SELECT * FROM reservations WHERE id = ?`).bind(RESERVA_ID).first<any>();
    assert.deepEqual(depois, antes);
  });

  it("emissão manual continua funcionando e não fica vinculada a reserva", async () => {
    const servico = await servicoId("Serviço de teste");
    chamadas = 0;
    responder = async () =>
      respostaNfse(
        CHAVE_MANUAL,
        `<NFSe><nNFSe>7003</nNFSe><nDFSe>PROT-7003</nDFSe><dhProc>2026-12-20T12:00:00-03:00</dhProc><vISSQN>50.00</vISSQN></NFSe>`,
      );
    const r = await emitirNfse(
      {
        companyId: 1, userId: 1, idempotencyKey: "FS-1-manual-apos-res-0003",
        sourceType: "manual", serviceConfigId: servico, taker: TOMADOR as any,
        amountCents: 100000, competenceDate: "2026-12-20", description: "Serviço manual",
      },
      deps(),
    );
    assert.equal(r.ok, true);
    assert.equal(r.ok && r.situacao, "autorizada");
    if (r.ok && r.situacao === "autorizada") {
      const nota = await obterNotaFiscal(1, r.nfseId);
      assert.equal(nota.reservation_id, null);
      const dps = await obterDpsFiscal(1, r.dpsId);
      assert.equal(dps.source_type, "manual");
      assert.equal(dps.source_id, null);
    }
  });

  it("lista DPS pendentes/rejeitadas pela reserva para exibir a situação na tela", async () => {
    await run(
      `INSERT INTO fiscal_dps
        (company_id, dps_id, environment, series, number, status, idempotency_key,
         source_type, source_id, service_config_id, competence_date, issue_at, amount_cents,
         description, service_code, taker_doc_type, taker_doc, taker_name, error_message)
       VALUES (1, 'DPS-TESTE-REJEITADA', 'homologacao', '1', 9999, 'rejeitada', 'FS-1-res-rejeitada-x',
               'reservation', ?, (SELECT id FROM fiscal_service_configs WHERE company_id = 1 LIMIT 1),
               '2026-12-20', '2026-12-20T10:00:00-03:00', 10000, 'Teste rejeitado', '010101',
               'CPF', '52998224725', 'Cliente Reserva Ltda', 'E123: rejeição simulada')`,
      [RESERVA_ID],
    );
    const dps = await listarDpsDaReserva(1, RESERVA_ID);
    assert.ok(dps.some((d) => d.status === "rejeitada" && d.error_message?.includes("E123")));
    assert.equal((await listarDpsDaReserva(2, RESERVA_ID)).length, 0);
    const p = await prefillReservaParaEmissao(1, RESERVA_ID);
    assert.ok(p!.notas.length >= 2);
    assert.ok(p!.dpsPendentes.some((d) => d.status === "rejeitada"));
  });
});
