import "server-only";
import { batch, one, run } from "../db";
import { lerVarWorker } from "../worker-env";
import {
  ErroCertificado,
  derParaPem,
  fingerprintSha256,
  lerPemCertificado,
  lerPkcs12,
  lerX509,
  validarParChaveCertificado,
  type CertificadoA1,
} from "./certificado-pkcs12";
import { situacaoCertificado, type SituacaoCertificado } from "./types";

/**
 * Certificado digital A1 — armazenamento seguro e isolado por empresa.
 *
 * REGRAS DE SEGURANÇA:
 *  - o .pfx e a senha NUNCA são guardados: na importação o arquivo é aberto em
 *    memória, a chave privada (PKCS#8) e o certificado (DER) são extraídos e o
 *    que fica no banco é o par CIFRADO (AES-GCM) com a chave FISCAL_CERT_KEY
 *    (secret do Worker). Sem esse secret a gravação é recusada;
 *  - nenhuma função pública devolve chave/certificado: a leitura do material só
 *    existe para assinar (obterMaterialAssinatura), uso interno do serviço;
 *  - o certificado de uma empresa nunca é lido por outra: todas as consultas
 *    filtram company_id vindo do contexto autenticado.
 */

const PREFIXO = "enc:v1:";

let chaveTeste: string | null = null;
/** Gancho de teste (igual ao padrão de platform-settings). */
export function __definirChaveCertificadoTeste(chave: string | null) {
  chaveTeste = chave;
}

async function lerChaveCifra(): Promise<string | null> {
  if (chaveTeste !== null) return chaveTeste;
  return await lerVarWorker("FISCAL_CERT_KEY");
}

function b64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function deB64(texto: string): Uint8Array {
  const bin = atob(texto);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function chaveAes(bruta: string): Promise<CryptoKey> {
  const material = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(bruta));
  return await crypto.subtle.importKey("raw", material, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

async function cifrar(bytes: Uint8Array): Promise<string> {
  const bruta = await lerChaveCifra();
  if (!bruta) {
    throw new ErroCertificado(
      "FISCAL_CERT_KEY (secret do Worker) ausente — defina com `wrangler secret put FISCAL_CERT_KEY --env <ambiente>` antes de cadastrar o certificado.",
    );
  }
  const chave = await chaveAes(bruta);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv }, chave, bytes as unknown as BufferSource),
  );
  const pacote = new Uint8Array(iv.length + ct.length);
  pacote.set(iv, 0);
  pacote.set(ct, iv.length);
  return PREFIXO + b64(pacote);
}

async function decifrar(texto: string): Promise<Uint8Array> {
  if (!texto.startsWith(PREFIXO)) throw new ErroCertificado("Conteúdo de certificado inválido.");
  const bruta = await lerChaveCifra();
  if (!bruta) throw new ErroCertificado("FISCAL_CERT_KEY ausente: certificado cifrado ilegível.");
  const pacote = deB64(texto.slice(PREFIXO.length));
  if (pacote.length <= 12) throw new ErroCertificado("Conteúdo de certificado inválido.");
  const chave = await chaveAes(bruta);
  try {
    const claro = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: pacote.slice(0, 12) },
      chave,
      pacote.slice(12),
    );
    return new Uint8Array(claro);
  } catch {
    throw new ErroCertificado("Não foi possível decifrar o certificado (FISCAL_CERT_KEY trocada?).");
  }
}

/* ------------------------------ importação ------------------------------ */

/**
 * Lê o arquivo enviado (.pfx/.p12 ou PEM com cert+chave PKCS#8).
 * A senha fica só em memória e é descartada no fim da função.
 */
export async function interpretarCertificado(
  arquivo: Uint8Array,
  senha: string,
): Promise<CertificadoA1> {
  if (!arquivo.length) throw new ErroCertificado("Arquivo de certificado vazio.");
  let base: CertificadoA1;
  const pareceDer = arquivo[0] === 0x30;
  if (pareceDer) {
    base = await lerPkcs12(arquivo, senha);
  } else {
    const pem = new TextDecoder().decode(arquivo);
    const par = await lerPemCertificado(pem, senha);
    const info = lerX509(par.certificateDer);
    info.fingerprintSha256 = await fingerprintSha256(par.certificateDer);
    base = { ...par, ...info };
  }
  await validarParChaveCertificado(base.privateKeyPkcs8, base.certificateDer);
  return base;
}

export type CertificadoPublico = {
  id: number;
  label: string;
  kind: string;
  subjectCn: string;
  issuerCn: string;
  serialNumber: string;
  fingerprintSha256: string;
  validFrom: string;
  validUntil: string;
  active: boolean;
  lastValidatedAt: string | null;
  situacao: SituacaoCertificado;
};

function publico(row: any): CertificadoPublico {
  return {
    id: row.id,
    label: row.label,
    kind: row.kind,
    subjectCn: row.subject_cn,
    issuerCn: row.issuer_cn,
    serialNumber: row.serial_number,
    fingerprintSha256: row.fingerprint_sha256,
    validFrom: row.valid_from,
    validUntil: row.valid_until,
    active: !!row.active,
    lastValidatedAt: row.last_validated_at,
    situacao: situacaoCertificado(row.valid_until),
  };
}

/** Metadados do certificado ativo (sem material sensível). */
export async function certificadoAtivo(companyId: number): Promise<CertificadoPublico | null> {
  const row = await one<any>(
    `SELECT id, label, kind, subject_cn, issuer_cn, serial_number, fingerprint_sha256,
            valid_from, valid_until, active, last_validated_at
       FROM fiscal_certificates WHERE company_id = ? AND active = 1`,
    [companyId],
  );
  return row ? publico(row) : null;
}

/** Histórico de certificados (metadados apenas). */
export async function listarCertificados(companyId: number): Promise<CertificadoPublico[]> {
  const rows = await one<any>(
    `SELECT COUNT(*) AS n FROM fiscal_certificates WHERE company_id = ?`,
    [companyId],
  );
  if (!rows?.n) return [];
  const { all } = await import("../db");
  const lista = await all<any>(
    `SELECT id, label, kind, subject_cn, issuer_cn, serial_number, fingerprint_sha256,
            valid_from, valid_until, active, last_validated_at
       FROM fiscal_certificates WHERE company_id = ? ORDER BY id DESC`,
    [companyId],
  );
  return lista.map(publico);
}

/**
 * Importa e guarda o certificado da empresa. Recusa certificado expirado.
 * Desativa o anterior e grava o novo na MESMA transação (batch).
 */
export async function salvarCertificado(input: {
  companyId: number;
  userId: number;
  arquivo: Uint8Array;
  senha: string;
  label?: string;
}): Promise<{ ok: true; certificado: CertificadoPublico } | { ok: false; erro: string }> {
  let cert: CertificadoA1;
  try {
    cert = await interpretarCertificado(input.arquivo, input.senha);
  } catch (e) {
    return { ok: false, erro: e instanceof ErroCertificado ? e.message : "Não foi possível ler o certificado A1 enviado." };
  }
  const agora = new Date();
  if (new Date(cert.validUntil).getTime() <= agora.getTime()) {
    return { ok: false, erro: `Certificado expirado em ${cert.validUntil}. Envie um certificado válido.` };
  }
  if (new Date(cert.validFrom).getTime() > agora.getTime() + 864e5) {
    return { ok: false, erro: `Certificado ainda não é válido (início em ${cert.validFrom}).` };
  }
  let encKey: string;
  let encCert: string;
  try {
    encKey = await cifrar(cert.privateKeyPkcs8);
    encCert = await cifrar(cert.certificateDer);
  } catch (e) {
    return { ok: false, erro: e instanceof Error ? e.message : "Não foi possível cifrar o certificado." };
  }
  const label = (input.label ?? "").trim().slice(0, 80) || "Certificado A1";
  try {
    await batch([
      {
        sql: `UPDATE fiscal_certificates SET active = 0, updated_at = datetime('now','localtime')
               WHERE company_id = ? AND active = 1`,
        params: [input.companyId],
      },
      {
        sql: `INSERT INTO fiscal_certificates
                (company_id, label, kind, subject_cn, issuer_cn, serial_number, fingerprint_sha256,
                 valid_from, valid_until, encrypted_private_key, encrypted_certificate, active,
                 last_validated_at, created_by)
              VALUES (?,?,'A1',?,?,?,?,?,?,?,?,1,datetime('now','localtime'),?)`,
        params: [
          input.companyId,
          label,
          cert.subjectCn,
          cert.issuerCn,
          cert.serialNumber,
          cert.fingerprintSha256,
          cert.validFrom,
          cert.validUntil,
          encKey,
          encCert,
          input.userId,
        ],
      },
    ]);
  } catch {
    return { ok: false, erro: "Não foi possível gravar o certificado. Nada foi salvo; tente novamente." };
  }
  const ativo = await certificadoAtivo(input.companyId);
  if (!ativo) return { ok: false, erro: "Certificado gravado, mas não foi possível relê-lo." };
  return { ok: true, certificado: ativo };
}

/** Remove (desativa) o certificado ativo da empresa. */
export async function removerCertificadoAtivo(companyId: number): Promise<void> {
  await run(
    `UPDATE fiscal_certificates SET active = 0, updated_at = datetime('now','localtime')
      WHERE company_id = ? AND active = 1`,
    [companyId],
  );
}

/**
 * Material para assinatura — USO INTERNO do serviço fiscal.
 * Nunca deve ser devolvido por action, API, log ou auditoria.
 */
export async function obterMaterialAssinatura(companyId: number): Promise<{
  privateKeyPkcs8: Uint8Array;
  certificateDer: Uint8Array;
  validUntil: string;
  subjectCn: string;
}> {
  const row = await one<any>(
    `SELECT encrypted_private_key, encrypted_certificate, valid_until, subject_cn
       FROM fiscal_certificates WHERE company_id = ? AND active = 1`,
    [companyId],
  );
  if (!row) throw new ErroCertificado("Nenhum certificado ativo cadastrado para a empresa.");
  if (new Date(row.valid_until).getTime() <= Date.now()) {
    throw new ErroCertificado(`Certificado expirado em ${row.valid_until}.`);
  }
  const privateKeyPkcs8 = await decifrar(row.encrypted_private_key);
  const certificateDer = await decifrar(row.encrypted_certificate);
  return { privateKeyPkcs8, certificateDer, validUntil: row.valid_until, subjectCn: row.subject_cn };
}

/** PEM completo para eventual binding mTLS (uso interno; nunca exposto). */
export async function pemParaMtls(companyId: number): Promise<{ certificatePem: string; privateKeyPem: string }> {
  const m = await obterMaterialAssinatura(companyId);
  return {
    certificatePem: derParaPem(m.certificateDer, "CERTIFICATE"),
    privateKeyPem: derParaPem(m.privateKeyPkcs8, "PRIVATE KEY"),
  };
}
