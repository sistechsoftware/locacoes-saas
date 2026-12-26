/**
 * Assinatura XMLDSig (enveloped) para DPS e eventos — WebCrypto.
 *
 * Usa RSASSA-PKCS1-v1_5 + SHA-256 (URI rsa-sha256) e digest SHA-256, o padrão
 * adotado pelo XMLDSig moderno. PENDÊNCIA TÉCNICA: confirmar as URIs exigidas
 * pelo leiaute vigente da NFS-e Nacional no XSD/manual oficial antes da
 * homologação (ver RELATORIO-MODULO-FISCAL.md).
 *
 * O documento é gerado por nós mesmos (dps.ts): não há comentários, CDATA,
 * atributos fora de ordem nem espaços entre tags, então a forma canônica
 * (C14N 1.0 inclusiva) do subelemento assinado é determinística: o próprio
 * subelemento com a declaração de namespace herdada no elemento raiz.
 */

export const XMLDSIG_NS = "http://www.w3.org/2000/09/xmldsig#";
const URI_C14N = "http://www.w3.org/TR/2001/REC-xml-c14n-20010315";
const URI_ENVELOPED = "http://www.w3.org/2000/09/xmldsig#enveloped-signature";
const URI_RSA_SHA256 = "http://www.w3.org/2001/04/xmldsig-more#rsa-sha256";
const URI_SHA256 = "http://www.w3.org/2001/04/xmlenc#sha256";

/* ------------------------------ base64 ------------------------------ */

export function bytesParaBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

export function base64ParaBytes(texto: string): Uint8Array {
  const bin = atob(texto.replace(/\s+/g, ""));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/* --------------------------- canonicalização --------------------------- */

/**
 * Forma canônica do subelemento assinado: recebe o trecho `<infDPS Id="...">…</infDPS>`
 * (ou `infPedReg`) e devolve o mesmo trecho com o namespace herdado declarado
 * no elemento raiz, como manda a C14N inclusiva.
 */
export function canonizarSubelemento(elemento: string, namespace: string): string {
  // remove declaração de namespace já existente no início da tag, se houver
  return elemento.replace(/^<([A-Za-z0-9:_-]+)(\s)/, `<$1 xmlns="${namespace}"$2`);
}

async function sha256Base64(texto: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(texto));
  return bytesParaBase64(new Uint8Array(digest));
}

function pemParaDer(pem: string): Uint8Array {
  return base64ParaBytes(pem.replace(/-----BEGIN [^-]+-----|-----END [^-]+-----/g, ""));
}

/**
 * Assina um documento gerado por dps.ts e anexa `<Signature>` como irmão do
 * elemento assinado (filho do elemento raiz).
 */
export async function assinarXml(input: {
  xmlSemAssinatura: string;
  /** Trecho exato do elemento a assinar (infDPS ou infPedReg). */
  elementoCanonico: string;
  namespace: string;
  privateKeyPkcs8: Uint8Array;
  certificateDer: Uint8Array;
}): Promise<string> {
  const infCanonico = canonizarSubelemento(input.elementoCanonico, input.namespace);
  const digestValue = await sha256Base64(infCanonico);

  const idMatch = /Id="([^"]+)"/.exec(input.elementoCanonico);
  if (!idMatch) throw new Error("Elemento a assinar sem atributo Id.");
  const referencia = `#${idMatch[1]}`;

  const signedInfo =
    `<SignedInfo xmlns="${XMLDSIG_NS}">` +
    `<CanonicalizationMethod Algorithm="${URI_C14N}"></CanonicalizationMethod>` +
    `<SignatureMethod Algorithm="${URI_RSA_SHA256}"></SignatureMethod>` +
    `<Reference URI="${referencia}">` +
    `<Transforms>` +
    `<Transform Algorithm="${URI_ENVELOPED}"></Transform>` +
    `<Transform Algorithm="${URI_C14N}"></Transform>` +
    `</Transforms>` +
    `<DigestMethod Algorithm="${URI_SHA256}"></DigestMethod>` +
    `<DigestValue>${digestValue}</DigestValue>` +
    `</Reference>` +
    `</SignedInfo>`;

  const chave = await crypto.subtle.importKey(
    "pkcs8",
    input.privateKeyPkcs8 as unknown as BufferSource,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const assinatura = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    chave,
    new TextEncoder().encode(signedInfo),
  );
  const signatureValue = bytesParaBase64(new Uint8Array(assinatura));
  const certBase64 = bytesParaBase64(input.certificateDer);

  const signature =
    `<Signature xmlns="${XMLDSIG_NS}">` +
    signedInfo +
    `<SignatureValue>${signatureValue}</SignatureValue>` +
    `<KeyInfo><X509Data><X509Certificate>${certBase64}</X509Certificate></X509Data></KeyInfo>` +
    `</Signature>`;

  // Insere a Signature antes do fechamento do elemento raiz (DPS/pedRegEvento).
  const idx = input.xmlSemAssinatura.lastIndexOf("</");
  if (idx < 0) throw new Error("XML sem elemento raiz para receber a assinatura.");
  return input.xmlSemAssinatura.slice(0, idx) + signature + input.xmlSemAssinatura.slice(idx);
}

/**
 * Verificação (usada nos testes e para conferência local da assinatura):
 * recalcula o digest do infDPS e verifica o SignatureValue com a chave pública
 * do certificado embutido no KeyInfo.
 */
export async function verificarXmlAssinado(xmlAssinado: string, namespace: string): Promise<boolean> {
  const infMatch = /<(infDPS|infPedReg)\b[^>]*>[\s\S]*?<\/\1>/.exec(xmlAssinado);
  const signedMatch = /<SignedInfo[^>]*>[\s\S]*?<\/SignedInfo>/.exec(xmlAssinado);
  const sigMatch = /<SignatureValue>([\s\S]*?)<\/SignatureValue>/.exec(xmlAssinado);
  const certMatch = /<X509Certificate>([\s\S]*?)<\/X509Certificate>/.exec(xmlAssinado);
  const digestMatch = /<DigestValue>([\s\S]*?)<\/DigestValue>/.exec(xmlAssinado);
  if (!infMatch || !signedMatch || !sigMatch || !certMatch || !digestMatch) return false;

  // SignedInfo sem a declaração xmlns no início do match: o regex pega a tag
  // com xmlns, então a forma canônica é exatamente o texto capturado.
  const digestEsperado = await sha256Base64(canonizarSubelemento(infMatch[0], namespace));
  if (digestEsperado !== digestMatch[1].trim()) return false;

  // Extrai a chave pública do certificado (reaproveita o parser DER simples).
  const certDer = base64ParaBytes(certMatch[1]);
  const spki = extrairSpkiDoCertificado(certDer);
  if (!spki) return false;
  const chave = await crypto.subtle.importKey(
    "spki",
    spki as unknown as BufferSource,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"],
  );
  return await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    chave,
    base64ParaBytes(sigMatch[1]) as unknown as BufferSource,
    new TextEncoder().encode(signedMatch[0]),
  );
}

/** Lê os bytes do certificate. Não importa o módulo de certificado para evitar ciclo. */
export function extrairSpkiDoCertificado(certDer: Uint8Array): Uint8Array | null {
  try {
    const root = lerTlv(certDer, 0);
    if (root.tag !== 0x30) return null;
    const tbs = lerTlv(certDer, root.conteudoInicio);
    if (tbs.tag !== 0x30) return null;
    let pos = tbs.conteudoInicio;
    const tbsFim = tbs.conteudoFim;
    while (pos < tbsFim) {
      const item = lerTlv(certDer, pos);
      // subjectPublicKeyInfo: SEQUENCE { AlgorithmIdentifier SEQUENCE, BIT STRING }
      if (item.tag === 0x30) {
        const filho1 = lerTlv(certDer, item.conteudoInicio);
        if (filho1.tag === 0x30) {
          const filho2 = lerTlv(certDer, filho1.conteudoFim);
          if (filho2.tag === 0x03 && item.conteudoFim <= tbsFim) {
            return certDer.slice(item.inicio, item.conteudoFim);
          }
        }
      }
      pos = item.conteudoFim;
    }
    return null;
  } catch {
    return null;
  }
}

type Tlv = { tag: number; inicio: number; conteudoInicio: number; conteudoFim: number };

/** Leitor TLV mínimo (DER definido) — também usado pelo parser PKCS#12. */
export function lerTlv(buf: Uint8Array, offset: number): Tlv {
  const tag = buf[offset];
  let pos = offset + 1;
  let len = buf[pos++];
  if (len & 0x80) {
    const n = len & 0x7f;
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + buf[pos++];
  }
  const conteudoInicio = pos;
  return { tag, inicio: offset, conteudoInicio, conteudoFim: conteudoInicio + len };
}

export { pemParaDer };
