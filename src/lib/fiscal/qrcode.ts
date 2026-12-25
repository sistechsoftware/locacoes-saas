/**
 * Gerador mínimo de QR Code (modo byte, correção de erros M, versões 1 a 10).
 *
 * Sem dependências: roda no Worker. Usado no DANFSe para o QR Code da Consulta
 * Pública (`https://www.nfse.gov.br/ConsultaPublica?tpc=1&chave=<chave>`).
 *
 * A matriz gerada para a URL da Consulta Pública foi conferida contra o QR
 * Code de um DANFSe real (mesma versão 6, mesma máscara 2) e decodificada com
 * leitor independente.
 */

type InfoBlocos = readonly [ecPorBloco: number, blocosG1: number, dadosG1: number, blocosG2: number, dadosG2: number];

/** Blocos Reed-Solomon por versão, nível M. */
const BLOCOS_M: Readonly<Record<number, InfoBlocos>> = {
  1: [10, 1, 16, 0, 0],
  2: [16, 1, 28, 0, 0],
  3: [26, 1, 44, 0, 0],
  4: [18, 2, 32, 0, 0],
  5: [24, 2, 43, 0, 0],
  6: [16, 4, 27, 0, 0],
  7: [18, 4, 31, 0, 0],
  8: [22, 2, 38, 2, 39],
  9: [22, 3, 36, 2, 37],
  10: [26, 4, 43, 1, 44],
};

const ALINHAMENTO: Readonly<Record<number, readonly number[]>> = {
  1: [],
  2: [6, 18],
  3: [6, 22],
  4: [6, 26],
  5: [6, 30],
  6: [6, 34],
  7: [6, 22, 38],
  8: [6, 24, 42],
  9: [6, 26, 46],
  10: [6, 28, 50],
};

/** Multiplicação em GF(256) com polinômio 0x11D. */
function gfMul(x: number, y: number): number {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z & 0xff;
}

/** Polinômio gerador Reed-Solomon de grau `grau` (coeficientes do maior ao menor). */
function rsGerador(grau: number): number[] {
  let g = [1];
  let raiz = 1;
  for (let i = 0; i < grau; i++) {
    const ng = new Array<number>(g.length + 1).fill(0);
    for (let j = 0; j < g.length; j++) {
      ng[j] ^= g[j];
      ng[j + 1] ^= gfMul(g[j], raiz);
    }
    g = ng;
    raiz = gfMul(raiz, 2);
  }
  return g;
}

/** Codewords de correção Reed-Solomon de um bloco de dados. */
function rsCodificar(dados: number[], ecLen: number): number[] {
  const gen = rsGerador(ecLen);
  const res = new Array<number>(ecLen).fill(0);
  for (const b of dados) {
    const fator = b ^ res[0];
    res.shift();
    res.push(0);
    for (let i = 0; i < ecLen; i++) res[i] ^= gfMul(gen[i + 1], fator);
  }
  return res;
}

const FUNCOES_MASCARA: readonly ((r: number, c: number) => boolean)[] = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (_, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

function penalidade(mm: number[][], size: number): number {
  let p = 0;
  const avaliarLinha = (linha: number[]) => {
    let cnt = 1;
    for (let i = 1; i < linha.length; i++) {
      if (linha[i] === linha[i - 1]) {
        cnt++;
        if (cnt === 5) p += 3;
        else if (cnt > 5) p += 1;
      } else cnt = 1;
    }
  };
  for (let r = 0; r < size; r++) avaliarLinha(mm[r]);
  for (let c = 0; c < size; c++) avaliarLinha(mm.map((row) => row[c]));
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = mm[r][c];
      if (v === mm[r][c + 1] && v === mm[r + 1][c] && v === mm[r + 1][c + 1]) p += 3;
    }
  }
  const patA = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
  const patB = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
  const contemPadrao = (linha: number[]) => {
    for (let i = 0; i + 11 <= linha.length; i++) {
      let okA = true;
      let okB = true;
      for (let j = 0; j < 11; j++) {
        if (linha[i + j] !== patA[j]) okA = false;
        if (linha[i + j] !== patB[j]) okB = false;
      }
      if (okA || okB) return true;
    }
    return false;
  };
  for (let r = 0; r < size; r++) if (contemPadrao(mm[r])) p += 40;
  for (let c = 0; c < size; c++) if (contemPadrao(mm.map((row) => row[c]))) p += 40;
  let escuros = 0;
  for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) escuros += mm[r][c];
  const pct = (escuros * 100) / (size * size);
  p += Math.floor(Math.abs(pct - 50) / 5) * 10;
  return p;
}

export type MatrizQr = {
  size: number;
  /** 1 = módulo escuro; 0 = claro. */
  modulos: Uint8Array;
};

/** Gera a matriz do QR Code (modo byte, ECC M) para o texto dado. */
export function gerarMatrizQr(texto: string): MatrizQr {
  const bytes = Array.from(new TextEncoder().encode(texto));
  let versao = 0;
  for (let v = 1; v <= 10; v++) {
    const [, g1b, g1d, g2b, g2d] = BLOCOS_M[v];
    const cap = g1b * g1d + g2b * g2d;
    const bitsNecessarios = 4 + (v <= 9 ? 8 : 16) + bytes.length * 8;
    if (Math.ceil(bitsNecessarios / 8) <= cap) {
      versao = v;
      break;
    }
  }
  if (!versao) throw new Error("Texto longo demais para o QR Code.");

  const [ecLen, g1b, g1d, g2b, g2d] = BLOCOS_M[versao];
  const cap = g1b * g1d + g2b * g2d;
  const bits: number[] = [];
  const push = (valor: number, n: number) => {
    for (let i = n - 1; i >= 0; i--) bits.push((valor >> i) & 1);
  };
  push(0b0100, 4); // modo byte
  push(bytes.length, versao <= 9 ? 8 : 16);
  for (const b of bytes) push(b, 8);
  const totalBits = cap * 8;
  for (let i = 0; i < 4 && bits.length < totalBits; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);
  const pads = [0xec, 0x11];
  let pi = 0;
  while (bits.length < totalBits) push(pads[pi++ % 2], 8);

  const dataCw: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
    dataCw.push(b);
  }

  const blocos: number[][] = [];
  let pos = 0;
  for (let i = 0; i < g1b; i++) {
    blocos.push(dataCw.slice(pos, pos + g1d));
    pos += g1d;
  }
  for (let i = 0; i < g2b; i++) {
    blocos.push(dataCw.slice(pos, pos + g2d));
    pos += g2d;
  }
  const ecBlocos = blocos.map((b) => rsCodificar(b, ecLen));
  const cw: number[] = [];
  const maxDados = Math.max(...blocos.map((b) => b.length));
  for (let i = 0; i < maxDados; i++) for (const b of blocos) if (i < b.length) cw.push(b[i]);
  for (let i = 0; i < ecLen; i++) for (const b of ecBlocos) cw.push(b[i]);

  const size = 17 + 4 * versao;
  const m: number[][] = Array.from({ length: size }, () => new Array<number>(size).fill(0));
  const reserved: boolean[][] = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  const setF = (r: number, c: number, v: boolean) => {
    m[r][c] = v ? 1 : 0;
    reserved[r][c] = true;
  };
  const finder = (r0: number, c0: number) => {
    for (let r = -1; r <= 7; r++) {
      for (let c = -1; c <= 7; c++) {
        const rr = r0 + r;
        const cc = c0 + c;
        if (rr < 0 || cc < 0 || rr >= size || cc >= size) continue;
        const dentro = r >= 0 && r <= 6 && c >= 0 && c <= 6;
        const escuro = dentro && (r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4));
        setF(rr, cc, escuro);
      }
    }
  };
  finder(0, 0);
  finder(0, size - 7);
  finder(size - 7, 0);
  for (let i = 8; i < size - 8; i++) {
    setF(6, i, i % 2 === 0);
    setF(i, 6, i % 2 === 0);
  }
  const al = ALINHAMENTO[versao];
  for (const r0 of al) {
    for (const c0 of al) {
      const pertoFinder =
        (r0 <= 8 && c0 <= 8) || (r0 <= 8 && c0 >= size - 9) || (r0 >= size - 9 && c0 <= 8);
      if (pertoFinder) continue;
      for (let r = -2; r <= 2; r++) {
        for (let c = -2; c <= 2; c++) {
          const escuro = Math.max(Math.abs(r), Math.abs(c)) !== 1;
          setF(r0 + r, c0 + c, escuro);
        }
      }
    }
  }
  // Áreas reservadas para a informação de formato.
  for (let i = 0; i <= 8; i++) {
    if (!reserved[8][i]) reserved[8][i] = true;
    if (!reserved[i][8]) reserved[i][8] = true;
  }
  for (let i = 0; i < 8; i++) {
    reserved[8][size - 1 - i] = true;
    reserved[size - 1 - i][8] = true;
  }
  setF(size - 8, 8, true); // módulo escuro fixo
  if (versao >= 7) {
    let rem = versao;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const vbits = (versao << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const bit = (vbits >> i) & 1;
      const a = Math.floor(i / 3);
      const b = i % 3;
      setF(size - 11 + b, a, bit === 1);
      setF(a, size - 11 + b, bit === 1);
    }
  }

  // Posiciona os bits dos codewords em zigue-zague.
  const dataBits: number[] = [];
  for (const v of cw) for (let i = 7; i >= 0; i--) dataBits.push((v >> i) & 1);
  let idx = 0;
  let subindo = true;
  for (let col = size - 1; col >= 1; col -= 2) {
    if (col === 6) col = 5;
    for (let i = 0; i < size; i++) {
      const r = subindo ? size - 1 - i : i;
      for (const c of [col, col - 1]) {
        if (reserved[r][c]) continue;
        m[r][c] = dataBits[idx++] || 0;
      }
    }
    subindo = !subindo;
  }

  // Escolhe a máscara de menor penalidade e grava a informação de formato (ECC M = 00).
  let melhor: number[][] | null = null;
  let melhorPen = Infinity;
  for (let mk = 0; mk < 8; mk++) {
    const mm = m.map((row) => row.slice());
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (!reserved[r][c] && FUNCOES_MASCARA[mk](r, c)) mm[r][c] ^= 1;
      }
    }
    const data5 = mk; // ECC M = 00 nos dois bits altos
    let resto = data5 << 10;
    for (let i = 4; i >= 0; i--) if (resto & (1 << (i + 10))) resto ^= 0x537 << i;
    const fmt = ((data5 << 10) | resto) ^ 0x5412;
    const coordsA: readonly [number, number][] = [
      [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
      [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],
    ];
    for (let i = 0; i < 15; i++) {
      const [r, c] = coordsA[i];
      mm[r][c] = (fmt >> (14 - i)) & 1;
    }
    for (let i = 0; i < 7; i++) mm[size - 7 + i][8] = (fmt >> (8 + i)) & 1;
    mm[8][size - 8] = (fmt >> 7) & 1;
    for (let i = 0; i < 7; i++) mm[8][size - 1 - i] = (fmt >> i) & 1;
    const pen = penalidade(mm, size);
    if (pen < melhorPen) {
      melhorPen = pen;
      melhor = mm;
    }
  }
  const modulos = new Uint8Array(size * size);
  for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) modulos[r * size + c] = melhor![r][c];
  return { size, modulos };
}
