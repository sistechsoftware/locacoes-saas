import "server-only";
import { all, getDb, insert, one, run } from "./db";
import { tenantCompanyId } from "./tenant";
import { settingsDaEmpresa } from "./settings";
import { equipamentosDaReserva } from "./contract-clauses";
import { gerarToken, sha256, TOKEN_VALIDO } from "./assinatura";
import { nowLocal, today } from "./format";
import { OPCOES_ENTREGA, type OpcaoEntrega } from "./entrega-textos";

export {
  DECLARACAO_ENTREGA,
  ESTADO_ENTREGA,
  estadoDoComprovante,
  OPCOES_ENTREGA,
  type EstadoEntrega,
  type OpcaoEntrega,
} from "./entrega-textos";

/**
 * Comprovante Digital de Entrega.
 *
 * Documento INDEPENDENTE do contrato: registra a conferencia feita no momento
 * da entrega, vinculado a reserva, sem tocar em status financeiro, pagamentos,
 * adiantamentos, saldo, status contratual ou quantidades contratadas.
 *
 * Seguranca:
 *   - token aleatorio forte; no banco fica apenas o hash (SHA-256);
 *   - acesso publico resolve SOMENTE o registro do token, e a pagina mostra
 *     apenas o necessario para a conferencia (nada financeiro, nada de outra
 *     reserva/empresa);
 *   - confirmacao acontece uma unica vez (UPDATE ... WHERE status='pendente');
 *   - validade configuravel (`delivery_link_days`, padrao 30 dias);
 *   - fotos validadas por tipo/tamanho e gravadas com o company_id do
 *     comprovante — nunca o fallback de tenant da requisicao publica;
 *   - depois de confirmado, o registro nao e reescrito: correcao futura sera um
 *     NOVO comprovante (coluna supersedes_id), preservando o historico.
 *
 * O `kind = 'entrega'` e a coluna `supersedes_id` deixam a arquitetura pronta
 * para o comprovante de DEVOLUCAO, que nao e implementado aqui.
 */

/* ------------------------------------------------------------------ */
/* Tipos e estados                                                     */
/* ------------------------------------------------------------------ */


/* ------------------------------------------------------------------ */
/* Leitura                                                             */
/* ------------------------------------------------------------------ */

async function empresa(companyId?: number): Promise<number> {
  return companyId !== undefined ? companyId : await tenantCompanyId();
}

export async function itensDaEntrega(reservationId: number, companyId?: number) {
  const equipamentos = await equipamentosDaReserva(reservationId, companyId);
  return equipamentos.map((e, i) => ({
    product_id: e.product_id,
    name: e.name,
    qty: e.qty,
    replace_cents: e.replace_cents,
    sort_order: i,
  }));
}

export async function comprovantesDaReserva(reservationId: number, companyId?: number) {
  const cid = await empresa(companyId);
  return await all<any>(
    `SELECT * FROM delivery_receipts WHERE reservation_id = ? AND company_id = ? AND kind = 'entrega'
      ORDER BY id DESC`,
    [reservationId, cid],
  );
}

export async function comprovantePorId(id: number, companyId?: number) {
  const cid = await empresa(companyId);
  return await one<any>(
    `SELECT d.*, r.number AS reservation_number, c.name AS customer_name, c.doc AS customer_doc
       FROM delivery_receipts d
       JOIN reservations r ON r.id = d.reservation_id
       JOIN customers c ON c.id = r.customer_id
      WHERE d.id = ? AND d.company_id = ?`,
    [id, cid],
  );
}

export async function itensDoComprovante(receiptId: number, companyId?: number) {
  const cid = await empresa(companyId);
  return await all<any>(
    `SELECT product_id, product_name, qty FROM delivery_receipt_items
      WHERE receipt_id = ? AND company_id = ? ORDER BY sort_order, id`,
    [receiptId, cid],
  );
}

export async function fotosDoComprovante(receiptId: number, companyId?: number) {
  const cid = await empresa(companyId);
  return await all<any>(
    `SELECT file_id, caption FROM delivery_receipt_photos WHERE receipt_id = ? AND company_id = ?
      ORDER BY id`,
    [receiptId, cid],
  );
}

/** Registro publico pelo token (hash). Nunca expoe dados financeiros. */
export async function comprovantePorToken(token: string) {
  if (!TOKEN_VALIDO.test(token)) return null;
  const hash = await sha256(token);
  // A identificacao da locadora sai de company_settings NA PAGINA, escopada
  // pelo company_id do registro (rota publica nao tem sessao).
  // Colunas explicitas: nada de id interno de usuario nem de dado financeiro
  // no payload que a pagina publica recebe.
  return await one<any>(
    `SELECT d.id, d.company_id, d.reservation_id, d.status, d.outcome, d.expires_at,
            d.viewed_at, d.confirmed_at, d.receiver_name, d.notes, d.document_hash,
            r.number AS reservation_number, r.event_date,
            c.name AS customer_name
       FROM delivery_receipts d
       JOIN reservations r ON r.id = d.reservation_id
       JOIN customers c ON c.id = r.customer_id
      WHERE d.token_hash = ? AND d.kind = 'entrega'
      LIMIT 1`,
    [hash],
  );
}

/* ------------------------------------------------------------------ */
/* Geracao do link                                                     */
/* ------------------------------------------------------------------ */

export type ResultadoLinkEntrega =
  | { ok: true; token: string; id: number }
  | { ok: false; erro: string };

function somarDias(dataISO: string, dias: number): string {
  const d = new Date(`${dataISO}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + dias);
  return d.toISOString().slice(0, 10);
}

/**
 * Gera o comprovante e o link exclusivo do cliente.
 *
 * O retrato dos itens (componentes dos kits, quantidades) e gravado agora: o
 * documento nao muda se a reserva for editada depois. Regerar cria um registro
 * novo (o anterior continua no historico); cria-se um por reserva enquanto o
 * ultimo ainda estiver pendente.
 */
export async function gerarComprovanteEntrega(
  reservationId: number,
  userId?: number,
  companyId?: number,
): Promise<ResultadoLinkEntrega> {
  const cid = await empresa(companyId);
  const reserva = await one<any>(`SELECT id, number, status FROM reservations WHERE id = ? AND company_id = ?`, [
    reservationId,
    cid,
  ]);
  if (!reserva) return { ok: false, erro: "Reserva não encontrada." };
  if (reserva.status === "cancelada") return { ok: false, erro: "Reserva cancelada não gera comprovante de entrega." };

  const atuais = await equipamentosDaReserva(reservationId, cid);
  if (!atuais.length) return { ok: false, erro: "A reserva não possui equipamentos para conferência." };

  const s = await settingsDaEmpresa(cid);
  const dias = Math.max(0, Number(s.delivery_link_days ?? 30) || 0);
  const token = gerarToken();
  const hash = await sha256(token);
  const expira = dias > 0 ? `${somarDias(today(), dias)}T23:59:59` : null;
  const snapshot = JSON.stringify(
    atuais.map((e) => ({ product_id: e.product_id, name: e.name, qty: e.qty, sort_order: 0 })),
  );

  // links anteriores ainda abertos perdem a validade: so o mais recente vale,
  // e assim nao existe confirmacao duplicada por dois links da mesma reserva
  await run(
    `UPDATE delivery_receipts SET status='cancelado', updated_at=?
      WHERE reservation_id = ? AND company_id = ? AND kind = 'entrega' AND status = 'pendente'`,
    [nowLocal(), reservationId, cid],
  );

  const id = await insert(
    `INSERT INTO delivery_receipts
       (company_id, reservation_id, kind, status, token_hash, expires_at, items_snapshot, created_by)
     VALUES (?,?,'entrega','pendente',?,?,?,?)`,
    [cid, reservationId, hash, expira, snapshot, userId ?? null],
  );
  for (let i = 0; i < atuais.length; i++) {
    const e = atuais[i];
    await insert(
      `INSERT INTO delivery_receipt_items (company_id, receipt_id, product_id, product_name, qty, sort_order)
       VALUES (?,?,?,?,?,?)`,
      [cid, id, e.product_id, e.name, e.qty, i],
    );
  }
  return { ok: true, token, id };
}

/* ------------------------------------------------------------------ */
/* Confirmacao do cliente                                              */
/* ------------------------------------------------------------------ */

export type EntradaEntrega = {
  opcao: string;
  nome: string;
  observacao?: string;
  aceite: boolean;
  fotos?: File[];
};

export function validarEntradaEntrega(e: Partial<EntradaEntrega>): string | null {
  const nome = String(e.nome ?? "").trim();
  if (nome.length < 3) return "Informe o nome completo de quem está recebendo os equipamentos.";
  if (nome.length > 120) return "Nome muito longo.";
  if (!OPCOES_ENTREGA.some((o) => o.value === e.opcao)) return "Selecione uma das opções de recebimento.";
  if (!e.aceite) return "É preciso declarar o recebimento para confirmar.";
  if (e.opcao !== "sem_divergencia" && String(e.observacao ?? "").trim().length < 5) {
    return "Descreva a divergência ou a avaria identificada.";
  }
  return null;
}

const FOTO_MIMES = ["image/jpeg", "image/png", "image/webp", "image/gif"];
const MAX_FOTO_BYTES = 1_500_000;
const MAX_FOTOS = 5;

/** Grava a foto no D1 com o tenant do COMPROVANTE (rota publica sem sessao). */
async function salvarFoto(file: File, companyId: number): Promise<string | null> {
  if (!(file instanceof File) || file.size === 0) return null;
  if (file.size > MAX_FOTO_BYTES) throw new Error("Foto muito grande (limite 1,5 MB por imagem).");
  const mime = (file.type || "image/jpeg").toLowerCase();
  if (!FOTO_MIMES.includes(mime)) throw new Error("Formato de foto não aceito. Use JPG, PNG, WEBP ou GIF.");
  const bytes = new Uint8Array(await file.arrayBuffer());
  const id = crypto.randomUUID().replace(/-/g, "");
  await getDb()
    .prepare(`INSERT INTO files (id, mime, size, data, company_id) VALUES (?,?,?,?,?)`)
    .bind(id, mime, bytes.length, bytes, companyId)
    .run();
  return id;
}

/**
 * Registra a confirmacao do cliente.
 *
 * A trava e o proprio UPDATE condicional: a primeira requisicao que encontrar
 * status='pendente' confirma; as demais recebem "ja confirmada". Nada do
 * comprovante e reescrito depois.
 */
export async function confirmarEntrega(
  token: string,
  entrada: EntradaEntrega,
  contexto: { ip?: string | null; userAgent?: string | null } = {},
): Promise<{ ok?: boolean; erro?: string }> {
  const erroEntrada = validarEntradaEntrega(entrada);
  if (erroEntrada) return { erro: erroEntrada };

  const registro = await comprovantePorToken(token);
  if (!registro) return { erro: "Link inválido." };
  if (registro.status === "confirmado") return { erro: "Esta entrega já foi confirmada." };
  if (registro.status !== "pendente") return { erro: "Este link não é mais válido." };

  const agora = nowLocal();
  if (registro.expires_at && agora.slice(0, 19) > String(registro.expires_at).slice(0, 19)) {
    return { erro: "Este link expirou. Peça um novo link à locadora." };
  }

  const nome = entrada.nome.trim();
  const observacao = String(entrada.observacao ?? "").trim().slice(0, 4000);
  const hash = await sha256(
    [registro.items_snapshot ?? "", entrada.opcao, nome, observacao, agora].join("\n---\n"),
  );

  const marcou = await run(
    `UPDATE delivery_receipts
        SET status='confirmado', outcome=?, receiver_name=?, notes=?, confirmed_at=?,
            ip_address=?, user_agent=?, document_hash=?, updated_at=?
      WHERE id=? AND status='pendente'`,
    [
      entrada.opcao,
      nome,
      observacao || null,
      agora,
      (contexto.ip ?? "").slice(0, 45) || null,
      (contexto.userAgent ?? "").slice(0, 300) || null,
      hash,
      agora,
      registro.id,
    ],
  );
  if (!marcou.meta.changes) return { erro: "Esta entrega já foi confirmada." };

  const fotos = (entrada.fotos ?? []).filter((f) => f instanceof File && f.size > 0).slice(0, MAX_FOTOS);
  for (const foto of fotos) {
    try {
      const fileId = await salvarFoto(foto, Number(registro.company_id));
      if (fileId) {
        await insert(
          `INSERT INTO delivery_receipt_photos (company_id, receipt_id, file_id, caption) VALUES (?,?,?,?)`,
          [registro.company_id, registro.id, fileId, null],
        );
      }
    } catch {
      // a confirmacao ja e valida; uma foto recusada nao invalida o aceite
    }
  }

  return { ok: true };
}

/** Marca a primeira abertura do link (estado "aguardando confirmacao"). */
export async function marcarVisualizado(registro: any): Promise<any> {
  if (!registro || registro.status !== "pendente" || registro.viewed_at) return registro;
  const agora = nowLocal();
  const r = await run(`UPDATE delivery_receipts SET viewed_at = ? WHERE id = ? AND viewed_at IS NULL`, [
    agora,
    registro.id,
  ]);
  return r.meta.changes ? { ...registro, viewed_at: agora } : registro;
}

/** Link publico do comprovante a partir do host da requisicao. */
export function linkPublicoEntrega(host: string, token: string): string {
  if (!host) return `/entrega/${token}`;
  const esquema = host.startsWith("localhost") || host.startsWith("127.") ? "http" : "https";
  return `${esquema}://${host}/entrega/${token}`;
}

/** Instante de expiracao legivel para as telas internas. */
export function expiracaoLegivel(c: any | null | undefined): string | null {
  return c?.expires_at ? String(c.expires_at).slice(0, 10) : null;
}
