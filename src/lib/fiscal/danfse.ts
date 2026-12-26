/**
 * DANFSe (PDF) — geração LOCAL conforme a Nota Técnica SE/CGNFS-e nº 008
 * (DANFSe v2.0, leiaute da NFS-e 1.02), a partir do XML da própria NFS-e
 * devolvida pela SEFIN. A API oficial de geração do DANFSe está suspensa e a
 * NT-008 orienta a geração local pelo emissor.
 *
 * Regras seguidas da NT-008:
 *  - uma página A4 retrato, borda de 1 pt, linhas divisórias de 0,5 pt;
 *  - fundo cinza (5%) no cabeçalho, nos títulos dos blocos e no campo
 *    "Emitente da NFS-e" e "Valor Líquido da NFS-e + IBS/CBS";
 *  - só imprime dados que existem no XML da NFS-e; campo ausente recebe "-";
 *  - QR Code com o endereço da Consulta Pública + chave de acesso;
 *  - "NFS-e SEM VALIDADE JURÍDICA" em vermelho quando tpAmb = 2;
 *  - marca d'água "CANCELADA" (diagonal, 50 pt, cinza) em nota cancelada;
 *  - blocos sem tomador, destinatário igual ao tomador e intermediário não
 *    identificado são substituídos pelo texto fixo da NT (notas 2 e 3);
 *  - operação sem incidência do ISSQN (tribISSQN = 4) troca o bloco do ISSQN
 *    pelo texto fixo da nota 4;
 *  - a linha de PIS/COFINS só é impressa para competência até 2026 (nota 7).
 *
 * O PDF é montado sem bibliotecas (roda no Worker): fontes Helvetica (métricas
 * compatíveis com Arial), logomarca oficial da NFS-e embutida como imagem e
 * QR Code desenhado em vetor.
 */
import { gerarMatrizQr } from "./qrcode";

const PT = 72 / 2.54; // pontos por centímetro
const ALTURA = 842;
const LARGURA = 595;

export type DadosDanfse = {
  /** XML da NFS-e (infNFSe). É a fonte dos campos impressos. */
  nfseXml?: string | null;
  accessKey: string;
  number: string;
  protocol: string;
  issueAt: string;
  competenceDate: string;
  issuerName: string;
  issuerCnpj: string;
  takerName: string;
  takerDoc: string;
  serviceDescription: string;
  serviceCode: string;
  amountCents: number;
  issRate: number;
  issAmountCents: number;
  status: string;
  cancellationReason?: string | null;
};

/* ------------------------------ XML mínimo ------------------------------ */

type NoXml = { nome: string; attrs: Record<string, string>; filhos: NoXml[]; texto: string };

function decodificarEntidades(s: string): string {
  return s.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, (inteiro, ent) => {
    switch (ent) {
      case "amp": return "&";
      case "lt": return "<";
      case "gt": return ">";
      case "quot": return '"';
      case "apos": return "'";
      default:
        if (ent.startsWith("#x") || ent.startsWith("#X")) return String.fromCodePoint(parseInt(ent.slice(2), 16));
        if (ent.startsWith("#")) return String.fromCodePoint(parseInt(ent.slice(1), 10));
        return inteiro;
    }
  });
}

/** Parser XML simples (elementos, atributos e texto) — suficiente para a NFS-e da SEFIN. */
function parseXml(xml: string): NoXml | null {
  const limpo = xml.replace(/<\?[\s\S]*?\?>/g, "").replace(/<!--[\s\S]*?-->/g, "");
  const re = /<\s*(\/?)\s*([A-Za-z_][\w:.-]*)((?:\s+[\w:.-]+\s*=\s*"[^"]*")*)\s*(\/?)\s*>/g;
  const doc: NoXml = { nome: "#doc", attrs: {}, filhos: [], texto: "" };
  const pilha: NoXml[] = [doc];
  let ultimo = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(limpo))) {
    const texto = limpo.slice(ultimo, m.index);
    if (texto.trim()) pilha[pilha.length - 1].texto += texto;
    ultimo = re.lastIndex;
    const fecha = m[1] === "/";
    const nome = m[2].split(":").pop() || m[2];
    const autoFecha = m[4] === "/";
    if (fecha) {
      if (pilha.length > 1) pilha.pop();
      continue;
    }
    const attrs: Record<string, string> = {};
    for (const a of m[3].matchAll(/([\w:.-]+)\s*=\s*"([^"]*)"/g)) attrs[a[1]] = decodificarEntidades(a[2]);
    const no: NoXml = { nome, attrs, filhos: [], texto: "" };
    pilha[pilha.length - 1].filhos.push(no);
    if (!autoFecha) pilha.push(no);
  }
  return doc.filhos[0] ?? null;
}

function achar(no: NoXml | null | undefined, ...caminho: string[]): NoXml | undefined {
  let atual: NoXml | undefined = no ?? undefined;
  for (const nome of caminho) {
    if (!atual) return undefined;
    atual = atual.filhos.find((f) => f.nome === nome);
  }
  return atual;
}

function valor(no: NoXml | null | undefined, ...caminho: string[]): string | undefined {
  const alvo = achar(no, ...caminho);
  const t = alvo?.texto.trim();
  if (!t) return undefined;
  return decodificarEntidades(t) || undefined;
}

/* ------------------------------ formatação ------------------------------ */

const TRACO = "-";

function numeroDe(s: string | undefined): number | undefined {
  if (s === undefined || s === "") return undefined;
  const n = Number(s.replace(",", "."));
  return Number.isFinite(n) ? n : undefined;
}

function duasCasas(n: number): string {
  const s = n.toFixed(2);
  return (s === "-0.00" ? "0,00" : s).replace(".", ",");
}

/** Valor em reais: "R$ 1.234,56"; ausente vira "-". */
function moeda(n: number | undefined): string {
  if (n === undefined) return TRACO;
  const [inteiro, decimais] = duasCasas(n).split(",");
  return `R$ ${inteiro.replace(/\B(?=(\d{3})+(?!\d))/g, ".")},${decimais}`;
}

/** Percentual de campo: "5,00%"; ausente vira "-". */
function percentual(n: number | undefined): string {
  return n === undefined ? TRACO : `${duasCasas(n)}%`;
}

/** Percentual da linha de totais aproximados (NT-008, nota 12): "11,33 %". */
function percentualEsp(n: number | undefined): string {
  return n === undefined ? TRACO : `${duasCasas(n)} %`;
}

function somar(...parcelas: (number | undefined)[]): number | undefined {
  const presentes = parcelas.filter((p): p is number => p !== undefined);
  if (presentes.length === 0) return undefined;
  const total = Math.round(presentes.reduce((s, p) => s + p, 0) * 100) / 100;
  return total === 0 ? 0 : total;
}

function formatarDoc(doc: string | undefined): string {
  if (!doc) return TRACO;
  const v = doc.replace(/[./\-\s]/g, "").toUpperCase();
  if (/^[0-9A-Z]{14}$/.test(v)) return `${v.slice(0, 2)}.${v.slice(2, 5)}.${v.slice(5, 8)}/${v.slice(8, 12)}-${v.slice(12)}`;
  if (/^[0-9]{11}$/.test(v)) return `${v.slice(0, 3)}.${v.slice(3, 6)}.${v.slice(6, 9)}-${v.slice(9)}`;
  return doc;
}

function formatarCep(cep: string | undefined): string {
  if (!cep) return TRACO;
  return /^[0-9]{8}$/.test(cep) ? `${cep.slice(0, 2)}.${cep.slice(2, 5)}-${cep.slice(5)}` : cep;
}

function formatarTelefone(fone: string | undefined): string {
  if (!fone) return TRACO;
  if (/^[0-9]{11}$/.test(fone)) return `(${fone.slice(0, 2)}) ${fone.slice(2, 7)}-${fone.slice(7)}`;
  if (/^[0-9]{10}$/.test(fone)) return `(${fone.slice(0, 2)}) ${fone.slice(2, 6)}-${fone.slice(6)}`;
  return fone;
}

function formatarCodTrib(codigo: string | undefined): string {
  if (!codigo) return TRACO;
  return /^[0-9]{6}$/.test(codigo) ? `${codigo.slice(0, 2)}.${codigo.slice(2, 4)}.${codigo.slice(4)}` : codigo;
}

function formatarNbs(codigo: string | undefined): string {
  if (!codigo) return TRACO;
  return /^[0-9]{9}$/.test(codigo) ? `${codigo.slice(0, 1)}.${codigo.slice(1, 5)}.${codigo.slice(5, 7)}.${codigo.slice(7)}` : codigo;
}

/** Data "AAAA-MM-DD" (ou ISO completo) para "DD/MM/AAAA". */
function formatarData(iso: string | undefined): string {
  if (!iso) return TRACO;
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso.trim());
  return m ? `${m[3]}/${m[2]}/${m[1]}` : TRACO;
}

/** Data/hora ISO para "DD/MM/AAAA HH:MM:SS" (usa a hora local informada no XML). */
function formatarDataHora(iso: string | undefined): string {
  if (!iso) return TRACO;
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?/.exec(iso.trim());
  return m ? `${m[3]}/${m[2]}/${m[1]} ${m[4]}:${m[5]}:${m[6] ?? "00"}` : TRACO;
}

const UF_POR_IBGE: Readonly<Record<string, string>> = {
  "11": "RO", "12": "AC", "13": "AM", "14": "RR", "15": "PA", "16": "AP", "17": "TO",
  "21": "MA", "22": "PI", "23": "CE", "24": "RN", "25": "PB", "26": "PE", "27": "AL",
  "28": "SE", "29": "BA", "31": "MG", "32": "ES", "33": "RJ", "35": "SP", "41": "PR",
  "42": "SC", "43": "RS", "50": "MS", "51": "MT", "52": "GO", "53": "DF",
};

function ufDoIbge(codigo: string | undefined): string | undefined {
  return codigo ? UF_POR_IBGE[codigo.slice(0, 2)] : undefined;
}

/** Descrições oficiais dos códigos do leiaute (NT-004/007/008). */
const DESCRICOES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  tpEmit: { "1": "Prestador", "2": "Tomador", "3": "Intermediário" },
  cStat: { "100": "NFS-e Gerada", "102": "NFS-e de Decisão Judicial", "103": "NFS-e Avulsa", "107": "NFS-e MEI" },
  finNFSe: { "0": "NFS-e regular" },
  opSimpNac: {
    "1": "Não Optante",
    "2": "Optante - Microempreendedor Individual (MEI)",
    "3": "Optante - Microempresa ou Empresa de Pequeno Porte (ME/EPP)",
  },
  regApTribSN: {
    "1": "Regime de apuração dos tributos federais e municipal pelo SN",
    "2": "Regime de apuração dos tributos federais pelo SN e ISSQN por fora do SN conforme respectiva legislação municipal do tributo",
    "3": "Regime de apuração dos tributos federais e municipal por fora do SN conforme respectivas legislações federal e municipal de cada tributo",
  },
  tribISSQN: { "1": "Operação tributável", "2": "Imunidade", "3": "Exportação de serviço", "4": "Não Incidência" },
  tpRetISSQN: { "1": "Não Retido", "2": "Retido pelo Tomador", "3": "Retido pelo Intermediário" },
  tpRetPisCofins: {
    "0": "PIS/COFINS/CSLL Não Retidos",
    "1": "PIS/COFINS Retidos",
    "2": "PIS/COFINS Não Retidos",
    "3": "PIS/COFINS/CSLL Retidos",
    "4": "PIS/COFINS Retidos, CSLL Não Retido",
    "5": "PIS Retido, COFINS/CSLL Não Retido",
    "6": "COFINS Retido, PIS/CSLL Não Retido",
    "7": "PIS Não Retido, COFINS/CSLL Retidos",
    "8": "PIS/COFINS Não Retidos, CSLL Retido",
    "9": "COFINS Não Retido, PIS/CSLL Retidos",
  },
  cNaoNIF: { "0": "Não informado na nota de origem", "1": "Dispensado do NIF", "2": "Não exigência do NIF" },
};

function descrever(conjunto: string, codigo: string | undefined): string {
  if (codigo === undefined) return TRACO;
  const tabela = DESCRICOES[conjunto];
  return tabela && Object.prototype.hasOwnProperty.call(tabela, codigo) ? tabela[codigo] : codigo;
}

function sem(valor: string | undefined): string {
  const t = valor?.trim();
  return t ? t : TRACO;
}

function concatenar(partes: (string | undefined)[]): string {
  if (partes.every((p) => !p)) return TRACO;
  return partes.map((p) => (p && p.trim() ? p.trim() : TRACO)).join(" / ");
}

function enderecoDe(end: NoXml | undefined): string {
  if (!end) return TRACO;
  const partes = [valor(end, "xLgr"), valor(end, "nro"), valor(end, "xCpl"), valor(end, "xBairro")]
    .map((p) => p?.trim())
    .filter((p): p is string => !!p);
  return partes.length ? partes.join(", ") : TRACO;
}

/* --------------------------- largura de texto --------------------------- */

const LARG_HELVETICA = "278 278 355 556 556 889 667 191 333 333 389 584 278 333 278 278 556 556 556 556 556 556 556 556 556 556 278 278 584 584 584 556 1015 667 667 722 722 667 611 778 722 278 500 667 556 833 722 778 667 778 722 667 611 722 667 944 667 667 611 278 278 278 469 556 333 556 556 500 556 556 278 556 556 222 222 500 222 833 556 556 556 556 333 500 278 556 500 722 500 500 500 334 260 334 584".split(" ").map(Number);
const LARG_HELVETICA_BOLD = "278 333 474 556 556 889 722 238 333 333 389 584 278 333 278 278 556 556 556 556 556 556 556 556 556 556 333 333 584 584 584 611 975 722 722 722 722 667 611 778 722 278 556 722 611 833 722 778 667 778 722 667 611 722 667 944 667 667 611 333 278 333 584 556 333 556 611 556 611 556 333 611 611 278 278 556 278 889 611 611 611 611 389 556 333 611 556 778 556 556 500 389 280 389 584".split(" ").map(Number);

/** Largura do texto em pontos (métricas Helvetica/Arial). */
function larguraTexto(s: string, size: number, bold: boolean): number {
  const tab = bold ? LARG_HELVETICA_BOLD : LARG_HELVETICA;
  let soma = 0;
  for (const ch of s) {
    const c = ch.codePointAt(0) ?? 0;
    if (c >= 32 && c <= 126) {
      soma += tab[c - 32];
    } else {
      const base = ch.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
      const cb = base.length === 1 ? base.charCodeAt(0) : 0;
      soma += cb >= 32 && cb <= 126 ? tab[cb - 32] : 556;
    }
  }
  return (soma * size) / 1000;
}

/** Corta o texto com "..." para caber na largura (em cm). */
function truncarPara(s: string, size: number, bold: boolean, larguraCm: number): string {
  const maxPt = larguraCm * PT;
  if (larguraTexto(s, size, bold) <= maxPt) return s;
  const sufixo = "...";
  let corte = s;
  while (corte.length > 0 && larguraTexto(corte + sufixo, size, bold) > maxPt) corte = corte.slice(0, -1);
  return corte.replace(/\s+$/, "") + sufixo;
}

/** Quebra o texto em linhas que cabem na largura (em cm); limita o número de linhas. */
function quebrarLinhas(s: string, size: number, bold: boolean, larguraCm: number, maxLinhas = 12): string[] {
  const maxPt = larguraCm * PT;
  const palavras = s.split(/\s+/).filter(Boolean);
  const linhas: string[] = [];
  let atual = "";
  const empurrar = () => {
    if (atual) {
      linhas.push(atual);
      atual = "";
    }
  };
  for (const palavra of palavras) {
    const tentativa = atual ? atual + " " + palavra : palavra;
    if (larguraTexto(tentativa, size, bold) <= maxPt) {
      atual = tentativa;
      continue;
    }
    empurrar();
    if (larguraTexto(palavra, size, bold) <= maxPt) {
      atual = palavra;
      continue;
    }
    let resto = palavra;
    while (resto.length > 0) {
      let n = resto.length;
      while (n > 1 && larguraTexto(resto.slice(0, n), size, bold) > maxPt) n--;
      linhas.push(resto.slice(0, n));
      resto = resto.slice(n);
    }
  }
  empurrar();
  if (linhas.length > maxLinhas) {
    const cortadas = linhas.slice(0, maxLinhas);
    cortadas[maxLinhas - 1] = truncarPara(cortadas[maxLinhas - 1], size, bold, larguraCm);
    return cortadas;
  }
  return linhas.length ? linhas : [TRACO];
}

/** Texto seguro para as fontes WinAnsi do PDF (uma linha). */
function textoWinAnsi(t: string): string {
  let out = "";
  const s = t.normalize("NFC").replace(/[\r\n\t]+/g, " ").replace(/\u00a0/g, " ");
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    const c = s.charCodeAt(i);
    if (ch === "–" || ch === "—") out += "-";
    else if (ch === "…") out += "...";
    else if (ch === "“" || ch === "”") out += '"';
    else if (ch === "‘" || ch === "’") out += "'";
    else if (c >= 0x20 && c <= 0x7e) out += ch;
    else if (c >= 0xa0 && c <= 0xff) out += ch;
    else out += "?";
  }
  return out;
}

function escaparPdf(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}

/* ------------------------------- logo NFS-e ------------------------------ */

// Logomarca oficial da NFS-e (540 x 107 px, RGB + máscara) comprimida com
// Flate/Zlib e embutida como XObject /Image com /SMask.
const LOGO_RGB_B64 = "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";
const LOGO_MASK_B64 = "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";

function decodificarBase64(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/* --------------------------------- PDF ---------------------------------- */

function bytesLatin1(s: string): Uint8Array {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
  return out;
}

function juntar(partes: Uint8Array[]): Uint8Array {
  const total = partes.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of partes) {
    out.set(p, pos);
    pos += p.length;
  }
  return out;
}

/** Monta o arquivo PDF 1.4 com os objetos fixos (fontes, logo) e o conteúdo. */
function montarArquivoPdf(conteudo: string): Uint8Array {
  const logoRgb = decodificarBase64(LOGO_RGB_B64);
  const logoMask = decodificarBase64(LOGO_MASK_B64);
  const conteudoBytes = bytesLatin1(conteudo);

  const objetos: Uint8Array[] = [];
  objetos[1] = bytesLatin1("<< /Type /Catalog /Pages 2 0 R >>");
  objetos[2] = bytesLatin1("<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
  objetos[3] = bytesLatin1(
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${LARGURA} ${ALTURA}] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> /XObject << /Im1 6 0 R >> >> /Contents 8 0 R >>`,
  );
  objetos[4] = bytesLatin1("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
  objetos[5] = bytesLatin1("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>");
  objetos[6] = juntar([
    bytesLatin1(
      `<< /Type /XObject /Subtype /Image /Width 540 /Height 107 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /SMask 7 0 R /Length ${logoRgb.length} >>\nstream\n`,
    ),
    logoRgb,
    bytesLatin1("\nendstream"),
  ]);
  objetos[7] = juntar([
    bytesLatin1(
      `<< /Type /XObject /Subtype /Image /Width 540 /Height 107 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode /Length ${logoMask.length} >>\nstream\n`,
    ),
    logoMask,
    bytesLatin1("\nendstream"),
  ]);
  objetos[8] = juntar([
    bytesLatin1(`<< /Length ${conteudoBytes.length} >>\nstream\n`),
    conteudoBytes,
    bytesLatin1("\nendstream"),
  ]);

  const partes: Uint8Array[] = [bytesLatin1("%PDF-1.4\n")];
  let tamanho = partes[0].length;
  const offsets: number[] = [];
  for (let i = 1; i < objetos.length; i++) {
    offsets[i] = tamanho;
    const cabecalho = bytesLatin1(`${i} 0 obj\n`);
    const rodape = bytesLatin1("\nendobj\n");
    partes.push(cabecalho, objetos[i], rodape);
    tamanho += cabecalho.length + objetos[i].length + rodape.length;
  }
  const inicioXref = tamanho;
  let xref = `xref\n0 ${objetos.length}\n0000000000 65535 f \n`;
  for (let i = 1; i < objetos.length; i++) xref += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  xref += `trailer\n<< /Size ${objetos.length} /Root 1 0 R >>\nstartxref\n${inicioXref}\n%%EOF\n`;
  partes.push(bytesLatin1(xref));
  return juntar(partes);
}

/* ------------------------------ DANFSe PDF ------------------------------ */

/**
 * Gera o DANFSe (PDF) de uma NFS-e. Retorna os bytes prontos para download.
 */
export function gerarDanfsePdf(dados: DadosDanfse): Uint8Array {
  const raiz = dados.nfseXml ? parseXml(dados.nfseXml) : null;
  const temXml = !!raiz;
  const inf = achar(raiz, "infNFSe") ?? raiz ?? undefined;
  const dps =
    achar(inf, "DPS", "infDPS") ??
    achar(raiz, "infDPS") ??
    achar(raiz, "DPS", "infDPS");

  /* ----- identificação ----- */
  const chave = sem(
    (inf?.attrs["Id"] ?? "").replace(/^NFS/i, "") || valor(inf, "chNFSe") || dados.accessKey,
  ).replace(/\s+/g, "");
  const chaveValida = chave !== TRACO ? chave : "";
  const tpAmb = valor(dps, "tpAmb");
  const homologacao = tpAmb === "2";
  const numNfse = valor(inf, "nNFSe") ?? (dados.number || undefined);
  const xLocEmi = valor(inf, "xLocEmi");
  const ambGer = valor(inf, "ambGer");
  const cStat = valor(inf, "cStat");
  const dhProc = valor(inf, "dhProc") ?? (dados.issueAt || undefined);
  const dCompet = valor(dps, "dCompet") ?? (dados.competenceDate || undefined);
  const nDps = valor(dps, "nDPS");
  const serieDps = valor(dps, "serie");
  const dhEmi = valor(dps, "dhEmi");
  const tpEmit = valor(dps, "tpEmit");
  const finNFSe = valor(dps, "finNFSe") ?? valor(dps, "IBSCBS", "finNFSe");

  /* ----- prestador ----- */
  const emit = achar(inf, "emit");
  const prest = achar(dps, "prest");
  const endEmit = achar(emit, "enderNac");
  const prestDocRaw =
    valor(emit, "CNPJ") ?? valor(emit, "CPF") ?? valor(prest, "CNPJ") ?? valor(prest, "CPF") ??
    (dados.issuerCnpj || undefined);
  const prestNome = valor(emit, "xNome") ?? valor(prest, "xNome") ?? (dados.issuerName || undefined);
  const prestMunUf = concatenar([xLocEmi, valor(endEmit, "UF")]);
  const endEmitCompleto = endEmit ?? achar(emit, "end");
  const endEmitNac = achar(endEmitCompleto, "endNac") ?? endEmitCompleto;
  const prestIbgeCep =
    valor(endEmitNac, "cMun") || valor(endEmitNac, "CEP")
      ? `${sem(valor(endEmitNac, "cMun"))} / ${formatarCep(valor(endEmitNac, "CEP"))}`
      : TRACO;
  const prestEndereco = enderecoDe(endEmitCompleto);
  const prestEmail = valor(emit, "email") ?? valor(prest, "email");
  const regTrib = achar(prest, "regTrib") ?? achar(emit, "regTrib");
  const simples = descrever("opSimpNac", valor(regTrib, "opSimpNac"));
  const regimeSn = descrever("regApTribSN", valor(regTrib, "regApTribSN"));

  /* ----- tomador ----- */
  const toma = achar(dps, "toma");
  const endToma = achar(toma, "end");
  const endTomaNac = achar(endToma, "endNac") ?? endToma;
  const cMunToma = valor(endTomaNac, "cMun");
  const cLocEmi = valor(dps, "cLocEmi") ?? valor(endEmitNac, "cMun");
  const cLocPrestacao = valor(dps, "serv", "locPrest", "cLocPrestacao");
  const nomeMunicipio = (cMun: string | undefined): string | undefined => {
    if (!cMun) return undefined;
    if (cMun === cLocEmi && xLocEmi) return xLocEmi;
    if (cMun === cLocPrestacao) return valor(inf, "xLocPrestacao");
    return undefined;
  };
  const tomaDocCodigo = valor(toma, "CNPJ") ?? valor(toma, "CPF");
  const tomaDoc = toma
    ? tomaDocCodigo
      ? formatarDoc(tomaDocCodigo)
      : valor(toma, "NIF") ?? descrever("cNaoNIF", valor(toma, "cNaoNIF"))
    : formatarDoc(dados.takerDoc || undefined);
  const tomaNome = valor(toma, "xNome") ?? (dados.takerName || undefined);
  const temTomador = !!toma || !!dados.takerName;
  const tomaMunUf = concatenar([nomeMunicipio(cMunToma), ufDoIbge(cMunToma)]);
  const tomaIbgeCep =
    valor(endTomaNac, "cMun") || valor(endTomaNac, "CEP")
      ? `${sem(valor(endTomaNac, "cMun"))} / ${formatarCep(valor(endTomaNac, "CEP"))}`
      : TRACO;
  const tomaEndereco = enderecoDe(endToma);

  /* ----- destinatário / intermediário ----- */
  const indDest = valor(dps, "indDest") ?? valor(dps, "IBSCBS", "indDest");
  const dest = achar(dps, "dest") ?? achar(dps, "IBSCBS", "dest");
  let textoDest = "O DESTINATÁRIO É O PRÓPRIO TOMADOR/ADQUIRENTE DA OPERAÇÃO";
  if (indDest !== undefined && indDest !== "0" && dest) {
    // O emissor do Locô sempre usa indDest = 0; outros casos mostram o destinatário em uma linha.
    const docDest = valor(dest, "CNPJ") ?? valor(dest, "CPF") ?? valor(dest, "NIF");
    textoDest = `DESTINATÁRIO: ${sem(valor(dest, "xNome"))} - ${formatarDoc(docDest)}`;
  }
  const interm = achar(dps, "interm");
  let textoInterm = "INTERMEDIÁRIO DA OPERAÇÃO NÃO IDENTIFICADO NA NFS-e";
  if (interm) {
    const docInterm = valor(interm, "CNPJ") ?? valor(interm, "CPF") ?? valor(interm, "NIF");
    textoInterm = `INTERMEDIÁRIO: ${sem(valor(interm, "xNome"))} - ${formatarDoc(docInterm)}`;
  }

  /* ----- serviço ----- */
  const cServ = achar(dps, "serv", "cServ");
  const cTribNac = valor(cServ, "cTribNac") ?? (dados.serviceCode || undefined);
  const cTribMun = valor(cServ, "cTribMun");
  const codigosServico = `${formatarCodTrib(cTribNac)} / ${sem(cTribMun)}`;
  const nbs = formatarNbs(valor(cServ, "cNBS"));
  const locPrest = achar(dps, "serv", "locPrest");
  const localPrestacao = concatenar([
    valor(inf, "xLocPrestacao"),
    ufDoIbge(cLocPrestacao),
    valor(locPrest, "cPaisPrestacao") ?? (cLocPrestacao ? "BR" : undefined),
  ]);
  const descTrib = valor(inf, "xTribMun")?.trim() || valor(inf, "xTribNac") || TRACO;
  const descServico = valor(cServ, "xDescServ") ?? (dados.serviceDescription || undefined) ?? TRACO;

  /* ----- ISSQN ----- */
  const tribMun = achar(dps, "valores", "trib", "tribMun");
  const tribISSQN = valor(tribMun, "tribISSQN");
  const issqnSuprimido = temXml ? !tribISSQN || tribISSQN === "4" : !tribMun;
  const cLocIncid = valor(inf, "cLocIncid");
  const localIncidencia = concatenar([
    valor(inf, "xLocIncid"),
    ufDoIbge(cLocIncid),
    valor(tribMun, "cPaisResult") ?? (cLocIncid ? "BR" : undefined),
  ]);
  const bcIssqn = moeda(
    numeroDe(valor(inf, "valores", "vBC")) ?? (temXml ? undefined : dados.amountCents / 100),
  );
  const aliqIssqn = percentual(
    numeroDe(valor(inf, "valores", "pAliqAplic")) ?? (temXml ? undefined : Number(dados.issRate || 0)),
  );
  const issqnApurado = moeda(
    numeroDe(valor(inf, "valores", "vISSQN")) ?? (temXml ? undefined : dados.issAmountCents / 100),
  );

  /* ----- tributação federal ----- */
  const tribFed = achar(dps, "valores", "trib", "tribFed");
  const piscofins = achar(tribFed, "piscofins");
  const tpRetPis = valor(piscofins, "tpRetPisCofins");
  const pisCofinsRetidos = tpRetPis === "1";
  const vPis = numeroDe(valor(piscofins, "vPis"));
  const vCofins = numeroDe(valor(piscofins, "vCofins"));
  const vRetCsll = numeroDe(valor(tribFed, "vRetCSLL"));
  const anoCompetencia = Number((dCompet ?? "").slice(0, 4)) || 0;
  const imprimirPisCofins = !(anoCompetencia > 2026);

  /* ----- IBS / CBS ----- */
  const ibsNfse = achar(inf, "IBSCBS");
  const ibsDps = achar(dps, "IBSCBS");
  const valsIbs = achar(ibsNfse, "valores");
  const totIbs = achar(ibsNfse, "totCIBS");
  const tribIbs = achar(ibsDps, "valores", "trib");
  const cst = valor(tribIbs, "CST") ?? valor(tribIbs, "gIBSCBS", "CST");
  const cClassTrib = valor(tribIbs, "cClassTrib") ?? valor(tribIbs, "gIBSCBS", "cClassTrib");
  const cLocalidadeIncid = valor(ibsNfse, "cLocalidadeIncid");
  const ajustesIbs = somar(
    numeroDe(valor(dps, "valores", "vDescCondIncond", "vDescIncond")),
    numeroDe(valor(inf, "valores", "vISSQN")),
    vPis,
    vCofins,
    numeroDe(valor(valsIbs, "vCalcReeRepRes")),
    numeroDe(valor(valsIbs, "vCalcAjusteBCIBSCBS")),
    numeroDe(valor(dps, "valores", "vAjusteBC", "vAjusteBCIBSCBSComExt")),
  );

  /* ----- valores totais ----- */
  const valsNfse = achar(inf, "valores");
  const vServ = numeroDe(valor(dps, "valores", "vServPrest", "vServ")) ?? (temXml ? undefined : dados.amountCents / 100);
  const vLiq = numeroDe(valor(valsNfse, "vLiq")) ?? (temXml ? undefined : dados.amountCents / 100);
  const totalIbsCbs = somar(
    numeroDe(valor(totIbs, "gIBS", "vIBSTot")),
    numeroDe(valor(totIbs, "gCBS", "vCBS")),
  );
  const vLiqMaisIbsCbs = ibsDps ? numeroDe(valor(totIbs, "vTotNF")) : vLiq;

  /* ----- informações complementares ----- */
  const infoCompl = achar(dps, "serv", "infoCompl");
  const complementos: [string, string | undefined][] = [
    ["Inf. Cont.", valor(infoCompl, "xInfComp")],
    ["NFS-e Subst.", valor(dps, "subst", "chSubstda")],
    ["Doc. Ref.", valor(infoCompl, "docRef")],
    ["Doc. Tec.", valor(infoCompl, "idDocTec")],
    ["Núm. Ped.", valor(infoCompl, "xPed")],
    ["Item Ped.", valor(infoCompl, "gItemPed", "xItemPed")],
    ["Inf. A. T. Mun.", valor(inf, "xOutInf")],
  ];
  const textoComplementos = complementos
    .filter(([, v]) => !!v && v.trim() !== "")
    .map(([rotulo, v]) => `${rotulo}: ${v!.replace(/\s+/g, " ").trim()}`)
    .join(" | ");
  const totTrib = achar(dps, "valores", "trib", "totTrib");
  const prefixoTotais = "Totais Aproximados dos Tributos cfe. Lei nº 12.741/2012: ";
  let linhaTotais: string;
  const vTotTrib = achar(totTrib, "vTotTrib");
  const pTotTrib = achar(totTrib, "pTotTrib");
  const pTotTribSn = valor(totTrib, "pTotTribSN");
  if (vTotTrib) {
    linhaTotais = `${prefixoTotais}Federais: ${moeda(numeroDe(valor(vTotTrib, "vTotTribFed")))}; Estaduais: ${moeda(numeroDe(valor(vTotTrib, "vTotTribEst")))}; Municipais: ${moeda(numeroDe(valor(vTotTrib, "vTotTribMun")))};`;
  } else if (pTotTrib) {
    linhaTotais = `${prefixoTotais}Federais: ${percentualEsp(numeroDe(valor(pTotTrib, "pTotTribFed")))}; Estaduais: ${percentualEsp(numeroDe(valor(pTotTrib, "pTotTribEst")))}; Municipais: ${percentualEsp(numeroDe(valor(pTotTrib, "pTotTribMun")))};`;
  } else if (pTotTribSn !== undefined) {
    linhaTotais = `${prefixoTotais}Alíquota no Simples Nacional: ${percentualEsp(numeroDe(pTotTribSn))}`;
  } else {
    linhaTotais = `${prefixoTotais}Federais: -; Estaduais: -; Municipais: -;`;
  }
  const textoInfoCompleta = [textoComplementos, linhaTotais].filter(Boolean).join(" | ");

  /* ------------------------- montagem do conteúdo ------------------------ */

  const ops: string[] = [];
  const fmt = (n: number): string => (Math.round(n * 100) / 100).toString();
  const px = (cm: number): number => cm * PT;
  const py = (cmTop: number): number => ALTURA - cmTop * PT;

  const retanguloCinza = (x: number, top: number, w: number, h: number) => {
    ops.push(`0.949 0.949 0.949 rg ${fmt(px(x))} ${fmt(py(top + h))} ${fmt(w * PT)} ${fmt(h * PT)} re f 0 0 0 rg`);
  };
  const linha = (top: number, x: number, w: number) => {
    ops.push(`0.5 w 0 0 0 RG ${fmt(px(x))} ${fmt(py(top))} m ${fmt(px(x + w))} ${fmt(py(top))} l S`);
  };
  const linhaColunas = (top: number) => {
    for (const x of [0.30, 5.40, 10.50, 15.60]) linha(top, x, 5.10);
  };

  const texto = (
    t: string,
    xCm: number,
    baseTop: number,
    size: number,
    bold: boolean,
    opcoes?: { centroEm?: number; maxLargura?: number; cor?: string },
  ) => {
    let s = textoWinAnsi(t);
    if (opcoes?.maxLargura !== undefined) s = truncarPara(s, size, bold, opcoes.maxLargura);
    let x = px(xCm);
    if (opcoes?.centroEm !== undefined) x = px(opcoes.centroEm) - larguraTexto(s, size, bold) / 2;
    ops.push(
      `BT ${opcoes?.cor ?? "0 0 0 rg"} /${bold ? "F2" : "F1"} ${size} Tf 1 0 0 1 ${fmt(x)} ${fmt(py(baseTop))} Tm (${escaparPdf(s)}) Tj ET`,
    );
  };

  const campo = (rotulo: string, conteudo: string, x: number, top: number, maxLargura: number) => {
    texto(rotulo, x, top + 0.20, 6, true, { maxLargura });
    texto(conteudo, x, top + 0.47, 7, false, { maxLargura });
  };

  // Borda da página: 1 pt.
  ops.push(
    `1 w 0 0 0 RG ${fmt(px(0.18))} ${fmt(py(0.18 + 29.35))} ${fmt(20.64 * PT)} ${fmt(29.35 * PT)} re S`,
  );

  /* Cabeçalho (fundo cinza 5%). */
  retanguloCinza(0.30, 0.20, 5.10, 1.20);
  retanguloCinza(5.40, 0.20, 10.20, 1.20);
  retanguloCinza(15.60, 0.20, 5.10, 1.20);
  // Logomarca oficial (4,08 x 0,81 cm).
  ops.push(
    `q ${fmt(4.08 * PT)} 0 0 ${fmt(0.81 * PT)} ${fmt(px(0.42))} ${fmt(py(1.17))} cm /Im1 Do Q`,
  );
  const centroCabecalho = 10.50;
  if (homologacao) {
    texto("DANFSe v2.0", 0, 0.62, 9, true, { centroEm: centroCabecalho });
    texto("Documento Auxiliar da NFS-e", 0, 0.88, 9, true, { centroEm: centroCabecalho });
    texto("NFS-e SEM VALIDADE JURÍDICA", 0, 1.18, 9, true, { centroEm: centroCabecalho, cor: "1 0 0 rg" });
  } else {
    texto("DANFSe v2.0", 0, 0.73, 9, true, { centroEm: centroCabecalho });
    texto("Documento Auxiliar da NFS-e", 0, 1.10, 9, true, { centroEm: centroCabecalho });
  }
  // NT-008: não exibir o município no cabeçalho quando o código de tributação nacional é do item 99.
  if (!(cTribNac ?? "").startsWith("99")) {
    texto(`Município: ${sem(xLocEmi)} - ${sem(valor(endEmit, "UF"))}`, 15.72, 0.66, 8, false, { maxLargura: 4.9 });
  }
  texto(`Ambiente Gerador: ${sem(ambGer)}`, 15.72, 0.92, 6, false, { maxLargura: 4.9 });
  texto(`Tipo de Ambiente: ${sem(tpAmb)}`, 15.72, 1.15, 6, false, { maxLargura: 4.9 });

  /* Dados da NFS-e + QR Code. */
  linha(1.41, 0.30, 20.40);
  texto("CHAVE DE ACESSO DA NFS-e", 0.42, 1.80, 7, true);
  texto(chaveValida || TRACO, 0.42, 2.08, 7, false, { maxLargura: 15.0 });

  texto("NÚMERO DA NFS-e", 0.42, 2.51, 7, true);
  texto(sem(numNfse), 0.42, 2.79, 7, false, { maxLargura: 5.0 });
  texto("COMPETÊNCIA DA NFS-e", 5.52, 2.51, 7, true);
  texto(formatarData(dCompet), 5.52, 2.79, 7, false, { maxLargura: 5.0 });
  texto("DATA E HORA DA EMISSÃO DA NFS-e", 10.62, 2.51, 7, true);
  texto(formatarDataHora(dhProc), 10.62, 2.79, 7, false, { maxLargura: 5.0 });

  texto("NÚMERO DA DPS", 0.42, 3.23, 7, true);
  texto(sem(nDps), 0.42, 3.51, 7, false, { maxLargura: 5.0 });
  texto("SÉRIE DA DPS", 5.52, 3.23, 7, true);
  texto(sem(serieDps), 5.52, 3.51, 7, false, { maxLargura: 5.0 });
  texto("DATA E HORA DA EMISSÃO DA DPS", 10.62, 3.23, 7, true);
  texto(formatarDataHora(dhEmi), 10.62, 3.51, 7, false, { maxLargura: 5.0 });

  retanguloCinza(0.30, 3.71, 5.10, 0.71);
  texto("EMITENTE DA NFS-e", 0.42, 3.94, 7, true);
  texto(descrever("tpEmit", tpEmit), 0.42, 4.22, 7, false, { maxLargura: 4.9 });
  texto("SITUAÇÃO DA NFS-e", 5.52, 3.94, 7, true);
  texto(descrever("cStat", cStat), 5.52, 4.22, 7, false, { maxLargura: 4.9 });
  texto("FINALIDADE", 10.62, 3.94, 7, true);
  texto(descrever("finNFSe", finNFSe), 10.62, 4.22, 7, false, { maxLargura: 5.0 });

  // QR Code da Consulta Pública (1,52 x 1,52 cm em X 17,48 / Y 1,67 cm).
  if (/^[0-9A-Za-z]{50}$/.test(chaveValida)) {
    const urlQr = `https://www.nfse.gov.br/ConsultaPublica?tpc=1&chave=${chaveValida}`;
    const qr = gerarMatrizQr(urlQr);
    const ladoCm = 1.52;
    const mod = ladoCm / qr.size;
    const x0 = 17.48;
    const y0 = 1.67;
    let qrOps = "";
    for (let r = 0; r < qr.size; r++) {
      let c = 0;
      while (c < qr.size) {
        if (qr.modulos[r * qr.size + c] !== 1) {
          c++;
          continue;
        }
        let fim = c + 1;
        while (fim < qr.size && qr.modulos[r * qr.size + fim] === 1) fim++;
        qrOps += `${fmt(px(x0 + c * mod))} ${fmt(py(y0 + (r + 1) * mod))} ${fmt((fim - c) * mod * PT)} ${fmt(mod * PT)} re `;
        c = fim;
      }
    }
    if (qrOps) ops.push(`0 0 0 rg ${qrOps}f`);
    texto("A autenticidade desta NFS-e pode ser verificada", 15.72, 3.44, 6, false);
    texto("pela leitura deste código QR ou pela consulta da", 15.72, 3.68, 6, false);
    texto("chave de acesso no portal nacional da NFS-e", 15.72, 3.92, 6, false);
  }

  /* PRESTADOR / FORNECEDOR */
  let y = 4.43; // linha do bloco
  linhaColunas(y);
  const basePrest = y + 0.01; // 4.44
  retanguloCinza(0.30, basePrest, 5.10, 0.67);
  texto("PRESTADOR / FORNECEDOR", 0.42, basePrest + 0.23, 7, true);
  campo("CNPJ / CPF / NIF", formatarDoc(prestDocRaw), 5.52, basePrest, 5.09);
  campo("Indicador Municipal (Inscrição)", sem(valor(prest, "IM") ?? valor(emit, "IM")), 10.62, basePrest, 5.09);
  campo("Telefone", formatarTelefone(valor(prest, "fone") ?? valor(emit, "fone")), 15.72, basePrest, 4.86);
  campo("Nome / Nome Empresarial", sem(prestNome), 0.42, basePrest + 0.67, 10.19);
  campo("Município / Sigla UF", prestMunUf, 10.62, basePrest + 0.67, 5.09);
  campo("Código IBGE / CEP", prestIbgeCep, 15.72, basePrest + 0.67, 4.86);
  campo("Endereço", prestEndereco, 0.42, basePrest + 1.34, 10.19);
  campo("E-mail", sem(prestEmail), 10.62, basePrest + 1.34, 10.19);
  campo("Simples Nacional na Data de Competência", simples, 0.42, basePrest + 2.01, 5.09);
  campo("Regime de Apuração Tributária pelo SN", regimeSn, 5.52, basePrest + 2.01, 10.19);
  y = basePrest + 2.68; // 7.12

  /* TOMADOR / ADQUIRENTE */
  y += 0.02; // 7.14
  linhaColunas(y);
  const baseToma = y + 0.01; // 7.15
  if (temTomador) {
    retanguloCinza(0.30, baseToma, 5.10, 0.67);
    texto("TOMADOR / ADQUIRENTE", 0.42, baseToma + 0.23, 7, true);
    campo("CNPJ / CPF / NIF", tomaDoc, 5.52, baseToma, 5.09);
    campo("Indicador Municipal (Inscrição)", sem(valor(toma, "IM")), 10.62, baseToma, 5.09);
    campo("Telefone", formatarTelefone(valor(toma, "fone")), 15.72, baseToma, 4.86);
    campo("Nome / Nome Empresarial", sem(tomaNome), 0.42, baseToma + 0.67, 10.19);
    campo("Município / Sigla UF", tomaMunUf, 10.62, baseToma + 0.67, 5.09);
    campo("Código IBGE / CEP", tomaIbgeCep, 15.72, baseToma + 0.67, 4.86);
    campo("Endereço", tomaEndereco, 0.42, baseToma + 1.34, 10.19);
    campo("E-mail", sem(valor(toma, "email")), 10.62, baseToma + 1.34, 10.19);
    y = baseToma + 2.01; // 9.16
  } else {
    texto("TOMADOR/ADQUIRENTE DA OPERAÇÃO NÃO IDENTIFICADO NA NFS-e", 0, baseToma + 0.22, 7, false, { centroEm: 10.50 });
    y = baseToma + 0.34;
  }

  /* Destinatário e intermediário (linhas fixas da NT-008, notas 2 e 3). */
  y += 0.02; // 9.18
  linha(y, 0.30, 20.40);
  texto(truncarPara(textoWinAnsi(textoDest), 7, false, 20.0), 0, y + 0.23, 7, false, { centroEm: 10.50 });
  y += 0.29; // 9.47
  linha(y, 0.30, 20.40);
  texto(truncarPara(textoWinAnsi(textoInterm), 7, false, 20.0), 0, y + 0.24, 7, false, { centroEm: 10.50 });
  y += 0.30; // 9.77

  /* SERVIÇO PRESTADO */
  y += 0.01; // 9.77
  linhaColunas(y);
  const baseServ = y + 0.01; // 9.78
  retanguloCinza(0.30, baseServ, 5.10, 0.67);
  texto("SERVIÇO PRESTADO", 0.42, baseServ + 0.23, 7, true);
  campo("Código de Tributação Nacional / Municipal", codigosServico, 5.52, baseServ, 5.09);
  campo("Código da NBS", nbs, 10.62, baseServ, 5.09);
  campo("Local da Prestação / Sigla UF / País", localPrestacao, 15.72, baseServ, 4.86);
  texto(truncarPara(textoWinAnsi(descTrib), 7, false, 20.2), 0.42, baseServ + 0.90, 7, false);
  texto("Descrição do Serviço", 0.42, baseServ + 1.30, 6, true);
  const linhasDesc = quebrarLinhas(textoWinAnsi(descServico), 7, false, 20.2, 12);
  for (let i = 0; i < linhasDesc.length; i++) texto(linhasDesc[i], 0.42, baseServ + 1.57 + i * 0.28, 7, false);
  y = baseServ + 1.77 + (linhasDesc.length - 1) * 0.28; // 11.55 no caso de 1 linha

  /* TRIBUTAÇÃO MUNICIPAL (ISSQN) */
  y += 0.01;
  if (issqnSuprimido) {
    linha(y, 0.30, 20.40);
    texto("TRIBUTAÇÃO MUNICIPAL (ISSQN) - OPERAÇÃO NÃO SUJEITA AO ISSQN", 0, y + 0.23, 7, false, { centroEm: 10.50 });
    y += 0.32;
  } else {
    linhaColunas(y);
    const baseIss = y + 0.01;
    retanguloCinza(0.30, baseIss, 5.10, 0.67);
    texto("TRIBUTAÇÃO MUNICIPAL (ISSQN)", 0.42, baseIss + 0.23, 7, true);
    campo("Tipo de Tributação do ISSQN", temXml ? descrever("tribISSQN", tribISSQN) : TRACO, 5.52, baseIss, 5.09);
    campo("Município / Sigla UF / País de Incidência do ISSQN", localIncidencia, 10.62, baseIss, 10.19);
    campo("BC ISSQN", bcIssqn, 0.42, baseIss + 0.67, 5.09);
    campo("Alíquota Aplicada", aliqIssqn, 5.52, baseIss + 0.67, 5.09);
    campo("Retenção do ISSQN", descrever("tpRetISSQN", valor(tribMun, "tpRetISSQN")), 10.62, baseIss + 0.67, 5.09);
    campo("ISSQN Apurado", issqnApurado, 15.72, baseIss + 0.67, 4.86);
    y = baseIss + 1.34;
    y += 0.02;
  }

  /* TRIBUTAÇÃO FEDERAL (EXCETO CBS) */
  linhaColunas(y);
  const baseFed = y + 0.01;
  retanguloCinza(0.30, baseFed, 5.10, 0.67);
  texto("TRIBUTAÇÃO FEDERAL (EXCETO CBS)", 0.42, baseFed + 0.23, 7, true);
  const contribRetidas = pisCofinsRetidos ? somar(vRetCsll, vPis, vCofins) : vRetCsll;
  campo("IRRF", moeda(numeroDe(valor(tribFed, "vRetIRRF"))), 5.52, baseFed, 5.09);
  campo("Contribuição Previdenciária - Retida", moeda(numeroDe(valor(tribFed, "vRetCP"))), 10.62, baseFed, 5.09);
  campo("Contribuições Sociais - Retidas", moeda(contribRetidas), 15.72, baseFed, 4.86);
  if (imprimirPisCofins) {
    campo("PIS - Débito Apuração Própria", moeda(pisCofinsRetidos ? (piscofins ? 0 : undefined) : vPis), 0.42, baseFed + 0.67, 5.09);
    campo("COFINS - Débito Apuração Própria", moeda(pisCofinsRetidos ? (piscofins ? 0 : undefined) : vCofins), 5.52, baseFed + 0.67, 5.09);
    campo(
      "Descrição Contrib. Sociais - Retidas",
      tpRetPis !== undefined ? `${tpRetPis} - ${descrever("tpRetPisCofins", tpRetPis)}` : TRACO,
      10.62,
      baseFed + 0.67,
      10.19,
    );
    y = baseFed + 1.34;
  } else {
    y = baseFed + 0.67;
  }
  y += 0.01;

  /* TRIBUTAÇÃO IBS / CBS */
  linhaColunas(y);
  const baseIbs = y + 0.01;
  retanguloCinza(0.30, baseIbs, 5.10, 0.67);
  texto("TRIBUTAÇÃO IBS / CBS", 0.42, baseIbs + 0.23, 7, true);
  campo("CST / cClassTrib", concatenar([cst, cClassTrib]), 5.52, baseIbs, 5.09);
  campo(
    "Indicador de Operação / Código IBGE Incidência / Município Incidência / Sigla UF",
    concatenar([valor(ibsDps, "cIndOp"), cLocalidadeIncid, valor(ibsNfse, "xLocalidadeIncid"), ufDoIbge(cLocalidadeIncid)]),
    10.62,
    baseIbs,
    10.19,
  );
  const pRedIbsUf = numeroDe(valor(valsIbs, "uf", "pRedAliqUF"));
  const pRedIbsMun = numeroDe(valor(valsIbs, "mun", "pRedAliqMun"));
  const pRedCbs = numeroDe(valor(valsIbs, "fed", "pRedAliqCBS"));
  campo("Exclusões e Reduções da Base de Cálculo", moeda(ibsNfse || ibsDps ? ajustesIbs : undefined), 0.42, baseIbs + 0.67, 5.09);
  campo("Base de Cálculo Após Exclusões e Reduções", moeda(numeroDe(valor(valsIbs, "vBC"))), 5.52, baseIbs + 0.67, 5.09);
  campo(
    "Red. Alíquota IBS / Red. Alíquota CBS",
    `${percentual(pRedIbsUf)} / ${percentual(pRedIbsMun)} / ${percentual(pRedCbs)}`,
    10.62,
    baseIbs + 0.67,
    5.09,
  );
  campo(
    "Alíquota - IBS UF / IBS Mun",
    `${percentual(numeroDe(valor(valsIbs, "uf", "pIBSUF")))} / ${percentual(numeroDe(valor(valsIbs, "mun", "pIBSMun")))}`,
    15.72,
    baseIbs + 0.67,
    4.86,
  );
  campo("Alíq. Efetiva Municipal - IBS", percentual(numeroDe(valor(valsIbs, "mun", "pAliqEfetMun"))), 0.42, baseIbs + 1.34, 5.09);
  campo("Valor Apurado Municipal - IBS", moeda(numeroDe(valor(totIbs, "gIBS", "gIBSMunTot", "vIBSMun"))), 5.52, baseIbs + 1.34, 5.09);
  campo("Alíq. Efetiva Estadual - IBS", percentual(numeroDe(valor(valsIbs, "uf", "pAliqEfetUF"))), 10.62, baseIbs + 1.34, 5.09);
  campo("Valor Apurado Estadual - IBS", moeda(numeroDe(valor(totIbs, "gIBS", "gIBSUFTot", "vIBSUF"))), 15.72, baseIbs + 1.34, 4.86);
  campo("Valor Total Apurado - IBS", moeda(numeroDe(valor(totIbs, "gIBS", "vIBSTot"))), 0.42, baseIbs + 2.01, 5.09);
  campo("Alíquota - CBS", percentual(numeroDe(valor(valsIbs, "fed", "pCBS"))), 5.52, baseIbs + 2.01, 5.09);
  campo("Alíquota Efetiva - CBS", percentual(numeroDe(valor(valsIbs, "fed", "pAliqEfetCBS"))), 10.62, baseIbs + 2.01, 5.09);
  campo("Valor Total Apurado - CBS", moeda(numeroDe(valor(totIbs, "gCBS", "vCBS"))), 15.72, baseIbs + 2.01, 4.86);
  y = baseIbs + 2.68; // 16.98
  y += 0.02; // 17.00

  /* VALOR TOTAL DA NFS-e */
  linhaColunas(y);
  const baseTot = y + 0.01; // 17.01
  retanguloCinza(0.30, baseTot, 5.10, 0.67);
  texto("VALOR TOTAL DA NFS-e", 0.42, baseTot + 0.23, 7, true);
  campo("VALOR DA OPERAÇÃO / SERVIÇO", moeda(vServ), 5.52, baseTot, 5.09);
  campo("Desconto Incondicionado", moeda(numeroDe(valor(dps, "valores", "vDescCondIncond", "vDescIncond"))), 10.62, baseTot, 5.09);
  campo("Desconto Condicionado", moeda(numeroDe(valor(dps, "valores", "vDescCondIncond", "vDescCond"))), 15.72, baseTot, 4.86);
  campo("Total das Retenções (ISSQN / Federais)", moeda(numeroDe(valor(valsNfse, "vTotalRet"))), 0.42, baseTot + 0.67, 5.09);
  campo("VALOR LÍQUIDO DA NFS-e", moeda(vLiq), 5.52, baseTot + 0.67, 5.09);
  campo("Total do IBS/CBS", moeda(totalIbsCbs), 10.62, baseTot + 0.67, 5.09);
  retanguloCinza(15.60, baseTot + 0.67, 5.10, 0.67);
  campo("VALOR LÍQUIDO DA NFS-e + IBS/CBS", moeda(vLiqMaisIbsCbs), 15.72, baseTot + 0.67, 4.86);
  y = baseTot + 1.34; // 18.35
  y += 0.01; // 18.36

  /* INFORMAÇÕES COMPLEMENTARES */
  linha(y, 0.30, 20.40);
  texto("INFORMAÇÕES COMPLEMENTARES", 0.42, y + 0.24, 7, true);
  const linhasInfo = quebrarLinhas(textoWinAnsi(textoInfoCompleta), 7, false, 20.2, 12);
  for (let i = 0; i < linhasInfo.length; i++) texto(linhasInfo[i], 0.42, y + 0.95 + i * 0.28, 7, false);

  /* CANHOTO (opcional, como no modelo da NT-008) */
  const topoCanhoto = 28.07;
  ops.push(
    `0.5 w 0 0 0 RG ${fmt(px(0.30))} ${fmt(py(topoCanhoto + 0.71))} ${fmt(20.44 * PT)} ${fmt(0.71 * PT)} re S`,
    `${fmt(px(5.40))} ${fmt(py(topoCanhoto + 0.71))} m ${fmt(px(5.40))} ${fmt(py(topoCanhoto))} l S`,
    `${fmt(px(10.50))} ${fmt(py(topoCanhoto + 0.71))} m ${fmt(px(10.50))} ${fmt(py(topoCanhoto))} l S`,
  );
  texto("DATA CIENTIFICAÇÃO:", 0.46, topoCanhoto + 0.22, 6, true);
  texto("IDENTIFICAÇÃO E ASSINATURA", 5.56, topoCanhoto + 0.22, 6, true);
  texto("Nº NFS-e / CHAVE NFS-e", 10.66, topoCanhoto + 0.22, 6, true);
  texto(`${sem(numNfse)} / ${chaveValida || TRACO}`, 10.66, topoCanhoto + 0.49, 7, false, { maxLargura: 9.8 });

  /* Marca d'água de cancelamento (NT-008, item 2.5.1). */
  if (dados.status === "cancelada") {
    const textoMarca = "CANCELADA";
    const tam = 50;
    const larguraMarca = larguraTexto(textoMarca, tam, false);
    const cos = Math.SQRT1_2;
    const inicioX = LARGURA / 2 - (larguraMarca * cos) / 2;
    const inicioY = ALTURA / 2 - (larguraMarca * cos) / 2;
    const matriz = [cos, cos, -cos, cos, inicioX, inicioY].map(fmt).join(" ");
    ops.push(`BT 0.65 g /F1 ${tam} Tf ${matriz} Tm (${textoMarca}) Tj ET 0 0 0 rg`);
  }

  return montarArquivoPdf(ops.join("\n"));
}
