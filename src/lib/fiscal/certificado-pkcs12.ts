/**
 * Certificado digital A1 — leitura de PKCS#12 (.pfx/.p12) e X.509.
 *
 * Implementação própria em TypeScript + WebCrypto (roda no Cloudflare Worker,
 * sem binários nativos e sem node:crypto). Suporta:
 *  - PKCS#12 com PBES2 (PBKDF2-HMAC-SHA1/256/384/512 + AES-128/192/256-CBC),
 *    formato padrão de exportação atual (OpenSSL 3, Autoridades ICP-Brasil);
 *  - sacos de certificado (certBag) e de chave (pkcs8ShroudedKeyBag e keyBag);
 *  - bundle PEM com a cadeia de certificados e a chave privada, sem cifra
 *    (PRIVATE KEY) ou cifrada em PKCS#8/PBES2 (ENCRYPTED PRIVATE KEY);
 *  - certificado X.509 DER: validade, serial, emissor e titular (CN).
 *
 * NÃO suporta PKCS#12 legado com PBE de 3DES/RC2 (pbeWithSHAAnd3KeyTripleDES-CBC
 * ou pbeWithSHAAnd40BitRC2-CBC). Nesse caso devolve um erro claro orientando a
 * reexportar o certificado com criptografia AES-256-CBC. PENDÊNCIA registrada
 * no relatório: confirmar se o certificado A1 da empresa usa PBES2/AES; se não,
 * a conversão deve ser feita fora do Worker (OpenSSL) antes do upload.
 */

export class ErroCertificado extends Error {
  constructor(mensagem: string) {
    super(mensagem);
    this.name = "ErroCertificado";
  }
}

type No = { tag: number; inicio: number; conteudoInicio: number; conteudoFim: number; fim: number };

function lerNo(buf: Uint8Array, offset: number): No {
  if (offset >= buf.length) throw new ErroCertificado("Estrutura DER inválida.");
  const tag = buf[offset];
  let pos = offset + 1;
  let len = buf[pos++];
  if (len === undefined) throw new ErroCertificado("Estrutura DER truncada.");
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n === 0 || n > 4) throw new ErroCertificado("Tamanho DER inválido.");
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + (buf[pos++] ?? 0);
  }
  const conteudoInicio = pos;
  const conteudoFim = conteudoInicio + len;
  if (conteudoFim > buf.length) throw new ErroCertificado("Estrutura DER além do limite.");
  return { tag, inicio: offset, conteudoInicio, conteudoFim, fim: conteudoFim };
}

function filhos(buf: Uint8Array, no: No): No[] {
  const out: No[] = [];
  let pos = no.conteudoInicio;
  while (pos < no.conteudoFim) {
    const filho = lerNo(buf, pos);
    out.push(filho);
    pos = filho.fim;
  }
  return out;
}

function bytes(buf: Uint8Array, no: No): Uint8Array {
  return buf.slice(no.conteudoInicio, no.conteudoFim);
}

function texto(buf: Uint8Array, no: No): string {
  return new TextDecoder("latin1").decode(bytes(buf, no));
}

function oid(buf: Uint8Array, no: No): string {
  const b = bytes(buf, no);
  if (!b.length) return "";
  const out: number[] = [Math.floor(b[0] / 40), b[0] % 40];
  let valor = 0;
  for (let i = 1; i < b.length; i++) {
    valor = valor * 128 + (b[i] & 0x7f);
    if (!(b[i] & 0x80)) {
      out.push(valor);
      valor = 0;
    }
  }
  return out.join(".");
}

function inteiro(buf: Uint8Array, no: No): number {
  let n = 0;
  for (let i = no.conteudoInicio; i < no.conteudoFim; i++) n = n * 256 + buf[i];
  return n;
}

function decimalParaHex(buf: Uint8Array, no: No): string {
  return Array.from(bytes(buf, no))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
}

/** Junta OCTET STRING construído (pedaços) ou primitivo. */
function octetos(buf: Uint8Array, no: No): Uint8Array {
  if (no.tag === 0x04) return bytes(buf, no);
  if (no.tag === 0x24) {
    const partes = filhos(buf, no).map((f) => octetos(buf, f));
    const total = partes.reduce((s, p) => s + p.length, 0);
    const out = new Uint8Array(total);
    let off = 0;
    for (const p of partes) {
      out.set(p, off);
      off += p.length;
    }
    return out;
  }
  throw new ErroCertificado("OCTET STRING esperado no PKCS#12.");
}

const OID_DATA = "1.2.840.113549.1.7.1";
const OID_SIGNED_DATA = "1.2.840.113549.1.7.2";
const OID_ENCRYPTED_DATA = "1.2.840.113549.1.7.6";
const OID_PBES2 = "1.2.840.113549.1.5.13";
const OID_PBKDF2 = "1.2.840.113549.1.5.12";
const OID_CERT_BAG = "1.2.840.113549.1.12.10.1.3";
const OID_KEY_BAG = "1.2.840.113549.1.12.10.1.1";
const OID_SHROUDED_KEY_BAG = "1.2.840.113549.1.12.10.1.2";
const OID_X509_CERT = "1.2.840.113549.1.9.22.1";
const AES_CBC: Record<string, string> = {
  "2.16.840.1.101.3.4.1.2": "AES-CBC-128",
  "2.16.840.1.101.3.4.1.22": "AES-CBC-192",
  "2.16.840.1.101.3.4.1.42": "AES-CBC-256",
};
const HASHES: Record<string, string> = {
  "1.2.840.113549.2.7": "SHA-1",
  "1.2.840.113549.2.9": "SHA-256",
  "1.2.840.113549.2.10": "SHA-384",
  "1.2.840.113549.2.11": "SHA-512",
};

/** Senha no formato do PKCS#12: BMPString (UTF-16BE) terminada em NUL. */
function senhaBmp(password: string): Uint8Array {
  const out = new Uint8Array(password.length * 2 + 2);
  for (let i = 0; i < password.length; i++) {
    const c = password.charCodeAt(i);
    out[i * 2] = c >> 8;
    out[i * 2 + 1] = c & 0xff;
  }
  return out;
}

function senhaUtf8(password: string): Uint8Array {
  return new TextEncoder().encode(password);
}

async function derivarChave(
  password: string,
  salt: Uint8Array,
  iteracoes: number,
  hash: string,
  bits: number,
  formato: "bmp" | "utf8",
): Promise<CryptoKey> {
  const material = formato === "bmp" ? senhaBmp(password) : senhaUtf8(password);
  const base = await crypto.subtle.importKey("raw", material as unknown as BufferSource, "PBKDF2", false, ["deriveBits"]);
  const derived = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt: salt as unknown as BufferSource, iterations: iteracoes, hash },
    base,
    bits,
  );
  return await crypto.subtle.importKey("raw", derived, { name: "AES-CBC" }, false, ["decrypt"]);
}

/** Decifra um bloco PBES2 (AlgorithmIdentifier + bytes cifrados). */
async function decifrarPbes2(algId: No, buf: Uint8Array, cifrado: Uint8Array, password: string): Promise<Uint8Array> {
  const algFilhos = filhos(buf, algId);
  if (algFilhos.length < 2 || oid(buf, algFilhos[0]) !== OID_PBES2) {
    throw new ErroCertificado(
      "Arquivo usa criptografia legada (3DES/RC2), não suportada no Worker. " +
        "Reexporte o certificado A1 com AES-256-CBC (ex.: OpenSSL 3 com -keypbe AES-256-CBC -certpbe AES-256-CBC) e envie novamente.",
    );
  }
  const params = algFilhos[1];
  const p = filhos(buf, params);
  if (p.length < 2) throw new ErroCertificado("Parâmetros PBES2 inválidos.");
  const kdf = filhos(buf, p[0]);
  const esquema = filhos(buf, p[1]);
  if (!kdf.length || oid(buf, kdf[0]) !== OID_PBKDF2) throw new ErroCertificado("PBKDF2 esperado no certificado.");
  const kdfParams = filhos(buf, kdf[1]);
  const salt = octetos(buf, kdfParams[0]);
  const iteracoes = inteiro(buf, kdfParams[1]);
  // PBKDF2-params: salt, iterationCount, keyLength (opcional), prf (opcional).
  const prfNo = kdfParams.slice(2).find((f) => f.tag === 0x30);
  const prfOid = prfNo ? oid(buf, filhos(buf, prfNo)[0]) : "1.2.840.113549.2.7";
  const hash = HASHES[prfOid];
  if (!hash) {
    throw new ErroCertificado(`Função de hash do certificado não suportada (${prfOid}).`);
  }
  const algCifra = AES_CBC[oid(buf, esquema[0])];
  if (!algCifra) {
    throw new ErroCertificado("Algoritmo de cifra do PKCS#12 não suportado (use AES-128/192/256-CBC).");
  }
  const iv = esquema[1] ? octetos(buf, esquema[1]) : new Uint8Array(0);
  const bits = algCifra === "AES-CBC-128" ? 128 : algCifra === "AES-CBC-192" ? 192 : 256;
  for (const formato of ["bmp", "utf8"] as const) {
    try {
      const chave = await derivarChave(password, salt, iteracoes, hash, bits, formato);
      const claro = await crypto.subtle.decrypt(
        { name: "AES-CBC", iv: iv as unknown as BufferSource },
        chave,
        cifrado as unknown as BufferSource,
      );
      return new Uint8Array(claro);
    } catch {
      // tenta o próximo formato de senha
    }
  }
  throw new ErroCertificado("Senha do certificado incorreta ou formato de cifra não suportado.");
}

/** Extrai os bytes de conteúdo de um ContentInfo (data ou signedData). */
function conteudoContentInfo(buf: Uint8Array, ci: No): Uint8Array {
  const c = filhos(buf, ci);
  if (c.length < 2) throw new ErroCertificado("ContentInfo inválido.");
  const tipo = oid(buf, c[0]);
  if (tipo === OID_DATA) {
    const inner = filhos(buf, c[1])[0];
    return octetos(buf, inner);
  }
  if (tipo === OID_SIGNED_DATA) {
    const sd = filhos(buf, c[1])[0];
    const sdFilhos = filhos(buf, sd);
    // encapContentInfo normalmente é o terceiro filho (após version e digestAlgorithms)
    for (const f of sdFilhos) {
      if (f.tag !== 0x30) continue;
      const ff = filhos(buf, f);
      if (ff.length >= 2 && oid(buf, ff[0]) === OID_DATA) {
        const inner = filhos(buf, ff[1])[0];
        return octetos(buf, inner);
      }
    }
  }
  throw new ErroCertificado("ContentInfo do PKCS#12 não reconhecido.");
}

export type CertificadoA1 = {
  /** Chave privada em PKCS#8 DER (pronta para importKey no WebCrypto). */
  privateKeyPkcs8: Uint8Array;
  /** Certificado X.509 em DER. */
  certificateDer: Uint8Array;
  serialNumber: string;
  subjectCn: string;
  issuerCn: string;
  validFrom: string;
  validUntil: string;
  fingerprintSha256: string;
};

/**
 * Interpreta um arquivo PKCS#12 (.pfx/.p12) e devolve a chave privada e o
 * certificado do titular (primeiro certBag encontrado; prefere o que tem
 * chave correspondente).
 */
export async function lerPkcs12(pfx: Uint8Array, password: string): Promise<CertificadoA1> {
  if (!pfx.length) throw new ErroCertificado("Arquivo de certificado vazio.");
  const raiz = lerNo(pfx, 0);
  if (raiz.tag !== 0x30) throw new ErroCertificado("Arquivo não é um PKCS#12 válido.");
  const topo = filhos(pfx, raiz);
  if (topo.length < 2) throw new ErroCertificado("PKCS#12 incompleto.");
  const authSafeBytes = conteudoContentInfo(pfx, topo[1]);
  const authSafe = lerNo(authSafeBytes, 0);
  if (authSafe.tag !== 0x30) throw new ErroCertificado("AuthenticatedSafe inválido.");
  const contentInfos = filhos(authSafeBytes, authSafe);

  let chavePkcs8: Uint8Array | null = null;
  const certificados: Uint8Array[] = [];

  for (const ci of contentInfos) {
    const c = filhos(authSafeBytes, ci);
    if (c.length < 2) continue;
    const tipo = oid(authSafeBytes, c[0]);
    let safeContentBytes: Uint8Array;
    if (tipo === OID_DATA) {
      safeContentBytes = octetos(authSafeBytes, filhos(authSafeBytes, c[1])[0]);
    } else if (tipo === OID_ENCRYPTED_DATA) {
      const ed = filhos(authSafeBytes, c[1])[0];
      const edFilhos = filhos(authSafeBytes, ed);
      // version, encryptedContentInfo
      const eci = edFilhos.find((f) => f.tag === 0x30);
      if (!eci) continue;
      const eciFilhos = filhos(authSafeBytes, eci);
      const algId = eciFilhos.find((f) => f.tag === 0x30);
      const cifradoNo = eciFilhos.find((f) => f.tag === 0x80) ?? eciFilhos[eciFilhos.length - 1];
      if (!algId || !cifradoNo) continue;
      safeContentBytes = await decifrarPbes2(algId, authSafeBytes, bytes(authSafeBytes, cifradoNo), password);
    } else {
      continue;
    }

    const safeContents = lerNo(safeContentBytes, 0);
    if (safeContents.tag !== 0x30) continue;
    for (const bag of filhos(safeContentBytes, safeContents)) {
      const partes = filhos(safeContentBytes, bag);
      if (partes.length < 2) continue;
      const bagId = oid(safeContentBytes, partes[0]);
      const valorBuf = conteudoInners(safeContentBytes, partes[1]);
      if (!valorBuf) continue;

      if (bagId === OID_CERT_BAG) {
        const cb = valorBuf.no;
        const cbFilhos = filhos(valorBuf.buf, cb);
        if (cbFilhos.length >= 2 && oid(valorBuf.buf, cbFilhos[0]) === OID_X509_CERT) {
          const der = octetos(valorBuf.buf, filhos(valorBuf.buf, cbFilhos[1])[0]);
          certificados.push(der);
        }
      } else if (bagId === OID_SHROUDED_KEY_BAG) {
        const epki = valorBuf.no;
        const epkiFilhos = filhos(valorBuf.buf, epki);
        if (epkiFilhos.length >= 2) {
          const der = await decifrarPbes2(epkiFilhos[0], valorBuf.buf, octetos(valorBuf.buf, epkiFilhos[1]), password);
          chavePkcs8 = der;
        }
      } else if (bagId === OID_KEY_BAG) {
        const pk = valorBuf.no;
        chavePkcs8 = valorBuf.buf.slice(pk.inicio, pk.fim);
      }
    }
  }

  if (!chavePkcs8) throw new ErroCertificado("Nenhuma chave privada encontrada no certificado.");
  if (!certificados.length) throw new ErroCertificado("Nenhum certificado encontrado no arquivo.");
  const certDer = await escolherCertificadoDaChave(chavePkcs8, certificados);
  const info = lerX509(certDer);
  info.fingerprintSha256 = await fingerprintSha256(certDer);
  return { privateKeyPkcs8: chavePkcs8, certificateDer: certDer, ...info };
}

/** Lê um campo [0] EXPLICIT e devolve o TLV interno junto com seu buffer. */
function conteudoInners(buf: Uint8Array, no: No): { buf: Uint8Array; no: No } | null {
  if (no.tag !== 0xa0) return null;
  const inner = lerNo(buf, no.conteudoInicio);
  return { buf, no: inner };
}

/* ------------------------------ X.509 ------------------------------ */

export type InfoCertificado = {
  serialNumber: string;
  subjectCn: string;
  issuerCn: string;
  validFrom: string;
  validUntil: string;
  fingerprintSha256: string;
};

function nomeCn(buf: Uint8Array, no: No): string {
  // Name ::= SEQUENCE OF SET OF SEQUENCE { type OID, value ANY }
  for (const rdn of filhos(buf, no)) {
    for (const atv of filhos(buf, rdn)) {
      const f = filhos(buf, atv);
      if (f.length >= 2 && oid(buf, f[0]) === "2.5.4.3") return texto(buf, f[1]);
    }
  }
  return "";
}

function dataX509(buf: Uint8Array, no: No): string {
  const s = texto(buf, no);
  if (no.tag === 0x17) {
    // UTCTime YYMMDDHHMMSSZ
    const yy = Number(s.slice(0, 2));
    const ano = yy >= 50 ? 1900 + yy : 2000 + yy;
    return `${ano}-${s.slice(2, 4)}-${s.slice(4, 6)}T${s.slice(6, 8)}:${s.slice(8, 10)}:${s.slice(10, 12)}Z`;
  }
  if (no.tag === 0x18) {
    // GeneralizedTime YYYYMMDDHHMMSSZ
    return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(8, 10)}:${s.slice(10, 12)}:${s.slice(12, 14)}Z`;
  }
  return s;
}

export function lerX509(certDer: Uint8Array): InfoCertificado {
  const raiz = lerNo(certDer, 0);
  if (raiz.tag !== 0x30) throw new ErroCertificado("Certificado X.509 inválido.");
  const cert = filhos(certDer, raiz);
  const tbs = cert[0];
  if (!tbs || tbs.tag !== 0x30) throw new ErroCertificado("TBSCertificate ausente.");
  const tbsFilhos = filhos(certDer, tbs);
  let i = 0;
  // [0] EXPLICIT version é opcional
  if (tbsFilhos[i]?.tag === 0xa0) i++;
  const serialNo = tbsFilhos[i++];
  i++; // signature AlgorithmIdentifier
  const issuerNo = tbsFilhos[i++];
  const validity = tbsFilhos[i++];
  const subjectNo = tbsFilhos[i++];
  if (!serialNo || !issuerNo || !validity || !subjectNo) throw new ErroCertificado("Certificado X.509 incompleto.");
  const [notBefore, notAfter] = filhos(certDer, validity);
  if (!notBefore || !notAfter) throw new ErroCertificado("Validade do certificado ausente.");
  return {
    serialNumber: decimalParaHex(certDer, serialNo),
    issuerCn: nomeCn(certDer, issuerNo),
    subjectCn: nomeCn(certDer, subjectNo),
    validFrom: dataX509(certDer, notBefore),
    validUntil: dataX509(certDer, notAfter),
    fingerprintSha256: "",
  };
}

export async function fingerprintSha256(der: Uint8Array): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", der as unknown as BufferSource);
  return Array.from(new Uint8Array(d))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join(":");
}

/** Converte DER em PEM (certificado ou chave). */
export function derParaPem(der: Uint8Array, rotulo: "CERTIFICATE" | "PRIVATE KEY"): string {
  let bin = "";
  for (let i = 0; i < der.length; i++) bin += String.fromCharCode(der[i]);
  const b64 = btoa(bin);
  const linhas = b64.match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${rotulo}-----\n${linhas.join("\n")}\n-----END ${rotulo}-----\n`;
}

/**
 * Confere se a chave privada corresponde ao certificado (mesma chave pública)
 * e se o par importa no WebCrypto para assinatura RSA-SHA256.
 */
export async function validarParChaveCertificado(privateKeyPkcs8: Uint8Array, certificateDer: Uint8Array): Promise<void> {
  let certSpki: Uint8Array | null = null;
  try {
    certSpki = extrairSpki(certificateDer);
  } catch {
    certSpki = null;
  }
  if (!certSpki) throw new ErroCertificado("Não foi possível ler a chave pública do certificado.");
  try {
    const pub = await crypto.subtle.importKey(
      "spki",
      certSpki as unknown as BufferSource,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      true,
      ["verify"],
    );
    const priv = await crypto.subtle.importKey(
      "pkcs8",
      privateKeyPkcs8 as unknown as BufferSource,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      true,
      ["sign"],
    );
    const jwkPub = await crypto.subtle.exportKey("jwk", pub);
    const jwkPriv = await crypto.subtle.exportKey("jwk", priv);
    if (jwkPub.n !== jwkPriv.n || jwkPub.e !== jwkPriv.e) {
      throw new ErroCertificado("A chave privada não corresponde ao certificado.");
    }
  } catch (e) {
    if (e instanceof ErroCertificado) throw e;
    throw new ErroCertificado("Par chave/certificado inválido para assinatura RSA-SHA256.");
  }
}

function extrairSpki(certDer: Uint8Array): Uint8Array {
  const raiz = lerNo(certDer, 0);
  const cert = filhos(certDer, raiz);
  const tbs = cert[0];
  const f = filhos(certDer, tbs);
  // subjectPublicKeyInfo: último SEQUENCE dentro do TBS antes das extensões [3]
  for (let i = 0; i < f.length - 1; i++) {
    if (f[i].tag === 0x30) {
      const a = filhos(certDer, f[i]);
      if (a.length === 2 && a[0].tag === 0x30 && a[1].tag === 0x03) {
        return certDer.slice(f[i].inicio, f[i].fim);
      }
    }
  }
  throw new ErroCertificado("SPKI não encontrado no certificado.");
}

/* ------------------------------ PEM ------------------------------ */

/**
 * Escolhe, entre os certificados do arquivo (titular + cadeia), aquele cuja
 * chave pública corresponde à chave privada. Assim a ordem do bundle não importa.
 */
async function escolherCertificadoDaChave(chavePkcs8: Uint8Array, certificados: Uint8Array[]): Promise<Uint8Array> {
  for (const der of certificados) {
    try {
      await validarParChaveCertificado(chavePkcs8, der);
      return der;
    } catch {
      // certificado da cadeia (AC intermediária/raiz): tenta o próximo
    }
  }
  throw new ErroCertificado("A chave privada não corresponde a nenhum certificado do arquivo.");
}

/** Decifra EncryptedPrivateKeyInfo (PKCS#8 cifrado com PBES2) usando a senha. */
async function decifrarChavePemCifrada(der: Uint8Array, password: string): Promise<Uint8Array> {
  const raiz = lerNo(der, 0);
  if (raiz.tag !== 0x30) throw new ErroCertificado("Chave PEM cifrada inválida.");
  const partes = filhos(der, raiz);
  if (partes.length < 2) throw new ErroCertificado("Chave PEM cifrada incompleta.");
  return await decifrarPbes2(partes[0], der, octetos(der, partes[1]), password);
}

/**
 * Lê um bundle PEM com a cadeia de certificados e a chave privada PKCS#8,
 * sem cifra (PRIVATE KEY) ou cifrada com PBES2/AES (ENCRYPTED PRIVATE KEY).
 * A senha só é usada quando a chave está cifrada.
 */
export async function lerPemCertificado(
  pem: string,
  password = "",
): Promise<{ privateKeyPkcs8: Uint8Array; certificateDer: Uint8Array }> {
  const certificados = [...pem.matchAll(/-----BEGIN CERTIFICATE-----([\s\S]*?)-----END CERTIFICATE-----/g)].map((m) =>
    base64ParaBytesLocal(m[1]),
  );
  if (!certificados.length) {
    throw new ErroCertificado("Arquivo PEM precisa conter ao menos um CERTIFICATE.");
  }

  let privateKeyPkcs8: Uint8Array;
  const cifrada = /-----BEGIN ENCRYPTED PRIVATE KEY-----([\s\S]*?)-----END ENCRYPTED PRIVATE KEY-----/.exec(pem);
  const simples = /-----BEGIN (PRIVATE KEY|RSA PRIVATE KEY)-----([\s\S]*?)-----END \1-----/.exec(pem);
  if (cifrada) {
    if (!password) {
      throw new ErroCertificado("Chave PEM cifrada: informe a senha do certificado para abrir o arquivo.");
    }
    privateKeyPkcs8 = await decifrarChavePemCifrada(base64ParaBytesLocal(cifrada[1]), password);
  } else if (simples) {
    if (/Proc-Type:\s*4,\s*ENCRYPTED/i.test(simples[2])) {
      throw new ErroCertificado(
        "Chave PEM em formato antigo (cabeçalho Proc-Type) não suportada. Reexporte em PKCS#12 AES-256 ou em PEM com ENCRYPTED PRIVATE KEY.",
      );
    }
    if (simples[1] === "RSA PRIVATE KEY") {
      throw new ErroCertificado("Chave PEM em PKCS#1 não suportada. Exporte em PKCS#8 (PRIVATE KEY) ou em PKCS#12 AES-256.");
    }
    privateKeyPkcs8 = base64ParaBytesLocal(simples[2]);
  } else {
    throw new ErroCertificado("Arquivo PEM precisa conter a chave privada (PRIVATE KEY ou ENCRYPTED PRIVATE KEY).");
  }

  const certificateDer = await escolherCertificadoDaChave(privateKeyPkcs8, certificados);
  return { certificateDer, privateKeyPkcs8 };
}

function base64ParaBytesLocal(texto: string): Uint8Array {
  const bin = atob(texto.replace(/\s+/g, ""));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
