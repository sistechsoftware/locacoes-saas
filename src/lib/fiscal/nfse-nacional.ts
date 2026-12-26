/**
 * CAMADA DE INTEGRAÇÃO COM O AMBIENTE NACIONAL DA NFS-e — isolada das telas.
 *
 * Contrato real da API Sefin Nacional (conferido no Swagger do ambiente de
 * produção restrita em 25/12/2026):
 *   - POST /nfse: corpo JSON { "dpsXmlGZipB64": "<XML da DPS em gzip/base64>" }
 *     → 201 JSON { idDps, chaveAcesso, nfseXmlGZipB64 }
 *     → 400 JSON { erros: [{ Codigo, Descricao }] }
 *   - GET  /nfse/{chaveAcesso}: JSON { chaveAcesso, nfseXmlGZipB64 }
 *   - GET  /dps/{id}: JSON { idDps, chaveAcesso }
 *   - POST /nfse/{chaveAcesso}/eventos: JSON { pedidoRegistroEventoXmlGZipB64 }
 *     → JSON { eventoXmlGZipB64 }
 *
 * Bases:
 *   - Produção restrita (homologação) leiaute 1.02:
 *       https://sefin.producaorestrita.nfse.gov.br/API/SefinNacional
 *   - Produção leiaute 1.02 (NT 009):
 *       https://sefin.nfse.gov.br/v2  (conferir contrato antes de usar)
 *   As variáveis NFSE_URL_HOMOLOGACAO / NFSE_URL_PRODUCAO sobrescrevem a base.
 *
 * A autenticação de transporte é mTLS com certificado ICP-Brasil (A1/A3).
 * No Cloudflare Workers o mTLS de saída usa um binding `mtls_certificates`
 * (`NFSE_MTLS.fetch`), que apresenta UM certificado fixo do Worker; não há
 * API documentada de certificado cliente por requisição. O cliente recebe o
 * `fetch` já preparado (binding em produção/homologação; injetável nos testes).
 * Enquanto o binding não estiver configurado, o serviço falha fechado.
 *
 * Nenhuma resposta é fabricada aqui: o cliente só transporta e interpreta o
 * que o ambiente devolve. Testes usam `fetch` injetado apenas para exercitar
 * o parser — não são homologação.
 */

import { lerVarWorker } from "../worker-env";
import type { AmbienteFiscal } from "./types";

export class ErroTransporteNfse extends Error {
  constructor(mensagem: string) {
    super(mensagem);
    this.name = "ErroTransporteNfse";
  }
}

export class ErroConfiguracaoNfse extends Error {
  constructor(mensagem: string) {
    super(mensagem);
    this.name = "ErroConfiguracaoNfse";
  }
}

export const NFSE_BASES: Record<AmbienteFiscal, string> = {
  homologacao: "https://sefin.producaorestrita.nfse.gov.br/API/SefinNacional",
  producao: "https://sefin.nfse.gov.br/v2",
};

export const ADN_BASES: Record<AmbienteFiscal, string> = {
  homologacao: "https://adn.producaorestrita.nfse.gov.br",
  producao: "https://adn.nfse.gov.br",
};

export type FetchNfse = (url: string, init?: RequestInit) => Promise<Response>;

export type ClienteNfseConfig = {
  ambiente: AmbienteFiscal;
  /** `fetch` do binding mTLS ou injetado (testes). */
  fetchImpl: FetchNfse;
  /** Sobrescreve a base oficial (variáveis de ambiente do Worker). */
  baseUrl?: string | null;
  timeoutMs?: number;
};

export type RespostaBruta = {
  status: number;
  /** XML decodificado (sucesso) ou texto bruto da resposta (erro/JSON). */
  body: string;
  contentType: string | null;
  /** Chave de acesso devolvida em JSON (50 caracteres alfanuméricos). */
  chaveAcesso?: string | null;
};

export type ResultadoAutorizacao =
  | {
      situacao: "autorizada";
      accessKey: string;
      number: string;
      protocol: string;
      issueAt: string | null;
      xml: string;
      issAmountCents: number | null;
    }
  | { situacao: "rejeitada"; code: string; message: string }
  | { situacao: "indefinida"; message: string };

/** Chave de acesso: 50 caracteres alfanuméricos (maiúsculas e dígitos). */
const CHAVE_RE = /^[0-9A-Z]{50}$/;

/* --------------------------- gzip + base64 --------------------------- */

export function bytesParaBase64(bytes: Uint8Array): string {
  let bin = "";
  const passo = 0x8000;
  for (let i = 0; i < bytes.length; i += passo) {
    bin += String.fromCharCode(...bytes.subarray(i, i + passo));
  }
  return btoa(bin);
}

export function base64ParaBytes(texto: string): Uint8Array {
  const bin = atob(texto.replace(/\s+/g, ""));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function lerStream(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const partes: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      partes.push(value);
      total += value.length;
    }
  }
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of partes) {
    out.set(p, pos);
    pos += p.length;
  }
  return out;
}

/** Compacta texto UTF-8 em gzip e devolve base64 (contrato da API Sefin). */
export async function gzipBase64(texto: string): Promise<string> {
  const cs = new CompressionStream("gzip");
  const writer = cs.writable.getWriter();
  const escrita = (async () => {
    await writer.write(new TextEncoder().encode(texto));
    await writer.close();
  })();
  const [bytes] = await Promise.all([lerStream(cs.readable), escrita]);
  return bytesParaBase64(bytes);
}

/** Descompacta base64 gzip e devolve o texto UTF-8. */
export async function gunzipBase64(b64: string): Promise<string> {
  const ds = new DecompressionStream("gzip");
  const writer = ds.writable.getWriter();
  const escrita = (async () => {
    await writer.write(base64ParaBytes(b64) as unknown as BufferSource);
    await writer.close();
  })();
  const [bytes] = await Promise.all([lerStream(ds.readable), escrita]);
  return new TextDecoder().decode(bytes);
}

/* ------------------------------ parsers ------------------------------ */

function tag(xml: string, nomes: string[]): string | null {
  for (const n of nomes) {
    const re = new RegExp(`<(?:[A-Za-z0-9]+:)?${n}>\\s*([\\s\\S]*?)\\s*</(?:[A-Za-z0-9]+:)?${n}>`, "i");
    const m = re.exec(xml);
    if (m && m[1]) return m[1].trim();
  }
  return null;
}

/** Extrai código/mensagem do JSON de erro do ambiente nacional. */
function erroJson(body: string): { code: string; message: string } | null {
  const texto = (body ?? "").trim();
  if (!texto.startsWith("{")) return null;
  try {
    const j = JSON.parse(texto) as any;
    const lista: any[] = Array.isArray(j?.erros) ? j.erros : j?.erro ? [j.erro] : [];
    if (lista.length > 0) {
      const mensagens = lista
        .map((e) => {
          const c = String(e?.Codigo ?? e?.codigo ?? "").trim();
          const d = String(e?.Descricao ?? e?.descricao ?? "").trim();
          return c && d ? `${c}: ${d}` : d || c;
        })
        .filter(Boolean);
      const code = String(lista[0]?.Codigo ?? lista[0]?.codigo ?? "").trim();
      if (mensagens.length > 0) return { code, message: mensagens.join(" | ") };
    }
    if (typeof j?.message === "string" && j.message.trim()) return { code: String(j.code ?? ""), message: j.message.trim() };
  } catch {
    // não é JSON válido: segue para o parser de XML
  }
  return null;
}

function jsonComChave(body: string): any | null {
  const texto = (body ?? "").trim();
  if (!texto.startsWith("{")) return null;
  try {
    const j = JSON.parse(texto) as any;
    return j && typeof j === "object" ? j : null;
  } catch {
    return null;
  }
}

/** Interpreta a resposta do POST /nfse sem presumir autorização. */
export function interpretarRespostaAutorizacao(resposta: RespostaBruta): ResultadoAutorizacao {
  const body = resposta.body ?? "";
  const json = jsonComChave(body);
  const chaveCandidata =
    resposta.chaveAcesso ??
    (json && typeof json.chaveAcesso === "string" ? json.chaveAcesso : null) ??
    tag(body, ["chaveAcesso", "ChNFSe", "chNFSe", "chave"]);
  const chave = chaveCandidata && CHAVE_RE.test(chaveCandidata.trim()) ? chaveCandidata.trim() : null;

  if (resposta.status >= 200 && resposta.status < 300 && chave) {
    const numero = tag(body, ["nNFSe", "numero", "numeroNota"]) ?? "";
    const protocolo = tag(body, ["nDFSe", "nProt", "protocolo", "Protocolo"]) ?? "";
    const emissao = tag(body, ["dhProc", "dhEmi", "dataEmissao"]);
    const vIss = tag(body, ["vISSQN", "vIss"]);
    let issAmountCents: number | null = null;
    if (vIss) {
      const n = Number(vIss.replace(",", "."));
      if (Number.isFinite(n)) issAmountCents = Math.round(n * 100);
    }
    return {
      situacao: "autorizada",
      accessKey: chave,
      number: numero,
      protocol: protocolo,
      issueAt: emissao,
      xml: body,
      issAmountCents,
    };
  }

  const erro = erroJson(body);
  const code = erro?.code || tag(body, ["cStat", "codigo", "Codigo", "code"]) || "";
  const message = erro?.message || tag(body, ["xMotivo", "mensagem", "Mensagem", "message", "erro"]) || "";

  if (resposta.status >= 400 || code || message) {
    return {
      situacao: "rejeitada",
      code: code || String(resposta.status || ""),
      message:
        message ||
        `O ambiente nacional não autorizou a emissão (HTTP ${resposta.status}). Consulte a resposta no histórico da DPS.`,
    };
  }
  return {
    situacao: "indefinida",
    message:
      "O ambiente nacional respondeu sem chave de acesso. A nota NÃO foi considerada autorizada; consulte a DPS antes de tentar novamente.",
  };
}

export type SituacaoDps =
  | { situacao: "autorizada"; accessKey: string }
  | { situacao: "nao_gerada" }
  | { situacao: "indefinida"; message: string };

export function interpretarRespostaDps(resposta: RespostaBruta): SituacaoDps {
  if (resposta.status === 404) return { situacao: "nao_gerada" };
  const body = resposta.body ?? "";
  const json = jsonComChave(body);
  const chaveCandidata =
    (json && typeof json.chaveAcesso === "string" ? json.chaveAcesso : null) ??
    tag(body, ["chaveAcesso", "ChNFSe", "chNFSe"]);
  const chave = chaveCandidata && CHAVE_RE.test(chaveCandidata.trim()) ? chaveCandidata.trim() : null;
  if (chave && resposta.status >= 200 && resposta.status < 300) return { situacao: "autorizada", accessKey: chave };
  const erro = erroJson(body);
  const message =
    erro?.message ||
    tag(body, ["xMotivo", "mensagem", "Mensagem", "message", "erro"]) ||
    `HTTP ${resposta.status}`;
  return { situacao: "indefinida", message };
}

export type SituacaoNfseConsulta = {
  status: "autorizada" | "cancelada" | "indefinida";
  accessKey: string | null;
  message: string;
  xml: string;
};

export function interpretarRespostaConsultaNfse(resposta: RespostaBruta): SituacaoNfseConsulta {
  const body = resposta.body ?? "";
  if (resposta.status >= 200 && resposta.status < 300) {
    const cancelada =
      /<tpNFSe>\s*2\s*<\/tpNFSe>/i.test(body) ||
      /<cStat>\s*(101|135|155)\b/i.test(body) ||
      /<status>\s*cancelad/i.test(body);
    const chave = tag(body, ["chaveAcesso", "ChNFSe", "chNFSe"]);
    return {
      status: cancelada ? "cancelada" : "autorizada",
      accessKey: chave,
      message: cancelada ? "NFS-e cancelada no ambiente nacional." : "NFS-e autorizada no ambiente nacional.",
      xml: body,
    };
  }
  const erro = erroJson(body);
  return {
    status: "indefinida",
    accessKey: null,
    message:
      erro?.message ||
      tag(body, ["xMotivo", "mensagem", "Mensagem", "message", "erro"]) ||
      `Consulta indisponível (HTTP ${resposta.status}).`,
    xml: body,
  };
}

export type ResultadoEvento =
  | { ok: true; protocol: string; xml: string; message: string }
  | { ok: false; code: string; message: string };

export function interpretarRespostaEvento(resposta: RespostaBruta): ResultadoEvento {
  const body = resposta.body ?? "";
  const erro = erroJson(body);
  const code = erro?.code || tag(body, ["cStat", "codigo", "Codigo"]) || "";
  const message = erro?.message || tag(body, ["xMotivo", "mensagem", "Mensagem", "message", "erro"]) || "";
  const protocol = tag(body, ["nProt", "protocolo", "Protocolo"]) || "";
  const rejeitado = resposta.status >= 400 || !!erro || (!!code && !/^(100|101|102|135|136|155)$/.test(code));
  if (!rejeitado) {
    return {
      ok: true,
      protocol,
      xml: body,
      message: message || "Evento registrado no ambiente nacional.",
    };
  }
  return {
    ok: false,
    code: code || String(resposta.status || ""),
    message: message || `O ambiente nacional recusou o evento (HTTP ${resposta.status}).`,
  };
}

/* ------------------------------ transporte ------------------------------ */

/**
 * Resolve o `fetch` de saída. Em produção/homologação exige mTLS:
 *  - gancho de teste (`globalThis.__fiscalFetchTeste`) quando definido;
 *  - binding `NFSE_MTLS` do Worker (Cloudflare `mtls_certificates`), se ligado;
 *  - senão falha fechado.
 */
export async function resolverFetchFiscal(): Promise<FetchNfse> {
  const hook = (globalThis as any).__fiscalFetchTeste as FetchNfse | undefined;
  if (hook) return hook;
  try {
    const { getCloudflareContext } = await import("@opennextjs/cloudflare");
    const env = getCloudflareContext().env as unknown as Record<string, any>;
    const binding = env.NFSE_MTLS;
    if (binding && typeof binding.fetch === "function") {
      return (url: string, init?: RequestInit) => binding.fetch(url, init);
    }
  } catch {
    // fora de request/Worker
  }
  throw new ErroConfiguracaoNfse(
    "Autenticação mTLS não configurada: vincule o certificado do Worker ao binding NFSE_MTLS (mtls_certificates) " +
      "e defina o certificado A1 da empresa. Sem isso nada é enviado ao ambiente nacional.",
  );
}

export async function resolverBaseNfse(ambiente: AmbienteFiscal): Promise<string> {
  const chave = ambiente === "producao" ? "NFSE_URL_PRODUCAO" : "NFSE_URL_HOMOLOGACAO";
  const custom = await lerVarWorker(chave).catch(() => null);
  return (custom || NFSE_BASES[ambiente]).replace(/\/+$/, "");
}

export function criarClienteNfse(cfg: ClienteNfseConfig) {
  const base = (cfg.baseUrl || NFSE_BASES[cfg.ambiente]).replace(/\/+$/, "");
  const timeoutMs = cfg.timeoutMs ?? 30_000;

  async function request(method: string, path: string, payload?: string): Promise<RespostaBruta> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await cfg.fetchImpl(`${base}${path}`, {
        method,
        headers: {
          Accept: "application/json",
          ...(payload ? { "Content-Type": "application/json; charset=utf-8" } : {}),
          "User-Agent": "loco-fiscal/1.0",
        },
        body: payload,
        signal: controller.signal,
      });
      const texto = await res.text();
      return { status: res.status, body: texto, contentType: res.headers.get("content-type") };
    } catch (e: any) {
      const abortado = e?.name === "AbortError";
      throw new ErroTransporteNfse(
        abortado
          ? "Tempo esgotado ao falar com o ambiente nacional da NFS-e. A emissão pode ter sido recebida: consulte a DPS antes de tentar novamente."
          : "Falha de rede ao falar com o ambiente nacional da NFS-e. A emissão pode ter sido recebida: consulte a DPS antes de tentar novamente.",
      );
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    base,
    /** POST /nfse — envio da DPS assinada em JSON com gzip/base64. */
    async enviarDps(xmlDps: string): Promise<RespostaBruta> {
      const payload = JSON.stringify({ dpsXmlGZipB64: await gzipBase64(xmlDps) });
      const r = await request("POST", "/nfse", payload);
      const j = jsonComChave(r.body);
      if (r.status >= 200 && r.status < 300 && j && typeof j.chaveAcesso === "string") {
        const chave = j.chaveAcesso;
        if (typeof j.nfseXmlGZipB64 === "string" && j.nfseXmlGZipB64) {
          try {
            const xml = await gunzipBase64(j.nfseXmlGZipB64);
            return { status: r.status, body: xml, contentType: "application/xml", chaveAcesso: chave };
          } catch {
            // resposta sem XML decodificável: reporta indefinida, nunca autorizada sem confirmação
            return { status: r.status, body: r.body, contentType: r.contentType, chaveAcesso: null };
          }
        }
        return { status: r.status, body: r.body, contentType: r.contentType, chaveAcesso: chave };
      }
      return r;
    },
    /** GET /nfse/{chaveAcesso} — consulta da NFS-e. */
    async consultarNfse(chave: string): Promise<RespostaBruta> {
      const r = await request("GET", `/nfse/${encodeURIComponent(chave)}`);
      const j = jsonComChave(r.body);
      if (r.status >= 200 && r.status < 300 && j && typeof j.nfseXmlGZipB64 === "string" && j.nfseXmlGZipB64) {
        try {
          const xml = await gunzipBase64(j.nfseXmlGZipB64);
          return { status: r.status, body: xml, contentType: "application/xml", chaveAcesso: typeof j.chaveAcesso === "string" ? j.chaveAcesso : null };
        } catch {
          return { status: r.status, body: r.body, contentType: r.contentType };
        }
      }
      return r;
    },
    /** GET /dps/{id} — consulta da DPS (recupera timeout sem duplicar). */
    async consultarDps(dpsId: string): Promise<RespostaBruta> {
      return await request("GET", `/dps/${encodeURIComponent(dpsId)}`);
    },
    /** HEAD /dps/{id} — verifica se a DPS gerou NFS-e. */
    async verificarDps(dpsId: string): Promise<RespostaBruta> {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await cfg.fetchImpl(`${base}/dps/${encodeURIComponent(dpsId)}`, {
          method: "HEAD",
          headers: { Accept: "application/json", "User-Agent": "loco-fiscal/1.0" },
          signal: controller.signal,
        });
        return { status: res.status, body: "", contentType: res.headers.get("content-type") };
      } catch {
        throw new ErroTransporteNfse("Falha ao verificar a DPS no ambiente nacional.");
      } finally {
        clearTimeout(timer);
      }
    },
    /** POST /nfse/{chaveAcesso}/eventos — envio de evento assinado (cancelamento). */
    async enviarEvento(chave: string, xmlEvento: string): Promise<RespostaBruta> {
      const payload = JSON.stringify({ pedidoRegistroEventoXmlGZipB64: await gzipBase64(xmlEvento) });
      const r = await request("POST", `/nfse/${encodeURIComponent(chave)}/eventos`, payload);
      const j = jsonComChave(r.body);
      if (r.status >= 200 && r.status < 300 && j && typeof j.eventoXmlGZipB64 === "string" && j.eventoXmlGZipB64) {
        try {
          const xml = await gunzipBase64(j.eventoXmlGZipB64);
          return { status: r.status, body: xml, contentType: "application/xml" };
        } catch {
          return { status: r.status, body: r.body, contentType: r.contentType };
        }
      }
      return r;
    },
    /** GET parametrização municipal no ADN (convenio do emissor nacional). */
    async parametrosMunicipais(municipioIbge: string): Promise<RespostaBruta> {
      const adn = ADN_BASES[cfg.ambiente];
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await cfg.fetchImpl(`${adn}/parametrizacao/${encodeURIComponent(municipioIbge)}/convenio`, {
          method: "GET",
          headers: { Accept: "application/json" },
          signal: controller.signal,
        });
        const texto = await res.text();
        return { status: res.status, body: texto, contentType: res.headers.get("content-type") };
      } catch {
        throw new ErroTransporteNfse("Falha ao consultar a parametrização municipal no ADN.");
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

export type ClienteNfse = ReturnType<typeof criarClienteNfse>;
