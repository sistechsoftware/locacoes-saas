/**
 * Comprovante Digital de Entrega.
 *
 * Cobre: geracao do link com token nao previsivel (hash no banco), acesso
 * publico sem login, retrato dos itens (kits abertos), confirmacao sem
 * divergencia / com divergencia / com avaria + fotos, recusa de confirmacao
 * duplicada, token invalido, expiracao, isolamento entre empresas, ausencia de
 * dados financeiros no payload publico e preservacao do historico.
 *
 * O comprovante NAO toca status financeiro, pagamentos, adiantamentos, saldo,
 * status contratual nem quantidades da reserva — os testes conferem isso.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createTestDb } from "./helpers/d1.ts";
import { all, insert, one, run } from "../src/lib/db.ts";
import { setSettings } from "../src/lib/settings.ts";
import { recalcReservation } from "../src/lib/reservations.ts";
import {
  comprovantePorId,
  comprovantePorToken,
  comprovantesDaReserva,
  confirmarEntrega,
  estadoDoComprovante,
  fotosDoComprovante,
  gerarComprovanteEntrega,
  itensDoComprovante,
  marcarVisualizado,
} from "../src/lib/delivery-receipt.ts";

let seq = 0;
let cliente = 0;

async function produto(nome: string, kind: "simples" | "kit" = "simples", replace = 0) {
  return await insert(
    `INSERT INTO products (code, name, kind, total_qty, rent_price_cents, replace_cents) VALUES (?,?,?,0,0,?)`,
    [`P-${String(++seq).padStart(3, "0")}`, nome, kind, replace],
  );
}

async function reservaCom(linhas: { product_id: number; qty: number; componentes?: { product_id: number; qty_per_unit: number }[] }[]) {
  const id = await insert(
    `INSERT INTO reservations (number, customer_id, status, event_date, total_cents) VALUES (?,?,'confirmada','2026-10-10',100000)`,
    [`LIMA-${String(++seq).padStart(3, "0")}`, cliente],
  );
  for (const l of linhas) {
    const itemId = await insert(
      `INSERT INTO reservation_items (reservation_id, product_id, qty, unit_price_cents) VALUES (?,?,?,5000)`,
      [id, l.product_id, l.qty],
    );
    for (const c of l.componentes ?? [{ product_id: l.product_id, qty_per_unit: 1 }]) {
      await insert(
        `INSERT INTO reservation_item_components (reservation_id, reservation_item_id, product_id, qty_per_unit, qty)
         VALUES (?,?,?,?,?)`,
        [id, itemId, c.product_id, c.qty_per_unit, c.qty_per_unit * l.qty],
      );
    }
  }
  await recalcReservation(id);
  return id;
}

async function cenarioKit() {
  const mesa = await produto("Mesa", "simples", 8000);
  const cadeira = await produto("Cadeira", "simples", 4000);
  const kit = await produto("Kit Mesa + Cadeiras", "kit", 0);
  await insert(`INSERT INTO product_components (parent_product_id, component_product_id, quantity) VALUES (?,?,1)`, [kit, mesa]);
  await insert(`INSERT INTO product_components (parent_product_id, component_product_id, quantity) VALUES (?,?,4)`, [kit, cadeira]);
  const reserva = await reservaCom([
    {
      product_id: kit,
      qty: 10,
      componentes: [
        { product_id: mesa, qty_per_unit: 1 },
        { product_id: cadeira, qty_per_unit: 4 },
      ],
    },
  ]);
  return { mesa, cadeira, kit, reserva };
}

beforeEach(async () => {
  createTestDb();
  seq = 0;
  cliente = await insert(`INSERT INTO customers (name, phone) VALUES ('Maria Souza','11988887777')`);
  await setSettings({ delivery_link_days: "30" });
});

describe("geracao e acesso ao link", () => {
  it("gera token e grava apenas o hash no banco", async () => {
    const { reserva } = await cenarioKit();
    const r = await gerarComprovanteEntrega(reserva, 1, 1);
    assert.ok(r.ok);
    if (!r.ok) return;
    assert.ok(r.token.length >= 16);
    const registro = await one<any>(`SELECT * FROM delivery_receipts WHERE id = ?`, [r.id]);
    assert.notEqual(registro.token_hash, r.token);
    assert.equal(registro.status, "pendente");
    assert.ok(registro.expires_at);
  });

  it("abre pelo token, sem sessao, e identifica reserva/cliente", async () => {
    const { reserva } = await cenarioKit();
    const r = await gerarComprovanteEntrega(reserva, 1, 1);
    assert.ok(r.ok);
    if (!r.ok) return;
    const pub = await comprovantePorToken(r.token);
    assert.ok(pub);
    assert.equal(pub.reservation_number, `LIMA-${String(seq).padStart(3, "0")}`);
    assert.equal(pub.customer_name, "Maria Souza");
  });

  it("token invalido ou adulterado nao devolve nada", async () => {
    assert.ok(!(await comprovantePorToken("x".repeat(20))));
    assert.ok(!(await comprovantePorToken("")));
    assert.ok(!(await comprovantePorToken("curto")));
    const { reserva } = await cenarioKit();
    const r = await gerarComprovanteEntrega(reserva, 1, 1);
    assert.ok(r.ok);
    if (!r.ok) return;
    const adulterado = r.token.slice(0, -1) + (r.token.endsWith("a") ? "b" : "a");
    assert.ok(!(await comprovantePorToken(adulterado)));
  });

  it("payload publico nao expoe dados financeiros", async () => {
    const { reserva } = await cenarioKit();
    const r = await gerarComprovanteEntrega(reserva, 1, 1);
    assert.ok(r.ok);
    if (!r.ok) return;
    const pub: any = await comprovantePorToken(r.token);
    for (const proibido of ["total_cents", "paid_cents", "balance", "customer_doc", "created_by"]) {
      assert.equal(proibido in pub, false, `payload público não deve conter ${proibido}`);
    }
  });

  it("itens refletem a reserva com kits abertos nos componentes", async () => {
    const { reserva } = await cenarioKit();
    const r = await gerarComprovanteEntrega(reserva, 1, 1);
    assert.ok(r.ok);
    if (!r.ok) return;
    const itens = await itensDoComprovante(r.id, 1);
    const porNome = new Map(itens.map((i) => [i.product_name, i.qty]));
    assert.equal(porNome.get("Mesa"), 10);
    assert.equal(porNome.get("Cadeira"), 40);
    assert.equal(itens.length, 2);
  });

  it("reserva sem equipamentos recusa a geracao", async () => {
    const vazia = await insert(
      `INSERT INTO reservations (number, customer_id, status, event_date) VALUES ('LIMA-VAZIA',?,'confirmada','2026-10-10')`,
      [cliente],
    );
    const r = await gerarComprovanteEntrega(vazia, 1, 1);
    assert.equal(r.ok, false);
  });
});

describe("confirmacao do cliente", () => {
  it("confirma sem divergencias e registra identificacao, data e hash", async () => {
    const { reserva } = await cenarioKit();
    const link = await gerarComprovanteEntrega(reserva, 1, 1);
    assert.ok(link.ok);
    if (!link.ok) return;

    const r = await confirmarEntrega(link.token, {
      opcao: "sem_divergencia",
      nome: "Maria Souza",
      aceite: true,
    });
    assert.ok(r.ok, r.erro);

    const c = await comprovantePorId(link.id, 1);
    assert.equal(c!.status, "confirmado");
    assert.equal(c!.outcome, "sem_divergencia");
    assert.equal(c!.receiver_name, "Maria Souza");
    assert.ok(c!.confirmed_at);
    assert.ok(c!.document_hash);
    assert.equal(estadoDoComprovante(c), "confirmado");
  });

  it("confirma com divergencia de quantidade exigindo descricao", async () => {
    const { reserva } = await cenarioKit();
    const link = await gerarComprovanteEntrega(reserva, 1, 1);
    assert.ok(link.ok);
    if (!link.ok) return;

    const semDescricao = await confirmarEntrega(link.token, {
      opcao: "divergencia_quantidade",
      nome: "Maria Souza",
      aceite: true,
    });
    assert.equal(semDescricao.ok, undefined);
    assert.ok(semDescricao.erro);

    const r = await confirmarEntrega(link.token, {
      opcao: "divergencia_quantidade",
      nome: "Maria Souza",
      observacao: "Faltaram 2 cadeiras.",
      aceite: true,
    });
    assert.ok(r.ok, r.erro);
    const c = await comprovantePorId(link.id, 1);
    assert.equal(estadoDoComprovante(c), "divergencia");
    assert.equal(c!.notes, "Faltaram 2 cadeiras.");
  });

  it("confirma avaria com fotos anexadas", async () => {
    const { reserva } = await cenarioKit();
    const link = await gerarComprovanteEntrega(reserva, 1, 1);
    assert.ok(link.ok);
    if (!link.ok) return;

    const foto = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "mesa.png", { type: "image/png" });
    const r = await confirmarEntrega(link.token, {
      opcao: "avaria",
      nome: "Maria Souza",
      observacao: "Uma mesa com canto quebrado.",
      aceite: true,
      fotos: [foto],
    });
    assert.ok(r.ok, r.erro);
    const c = await comprovantePorId(link.id, 1);
    assert.equal(estadoDoComprovante(c), "avaria");
    const fotos = await fotosDoComprovante(link.id, 1);
    assert.equal(fotos.length, 1);
  });

  it("nao confirma sem declaracao de recebimento nem sem opcao", async () => {
    const { reserva } = await cenarioKit();
    const link = await gerarComprovanteEntrega(reserva, 1, 1);
    assert.ok(link.ok);
    if (!link.ok) return;

    const semAceite = await confirmarEntrega(link.token, {
      opcao: "sem_divergencia",
      nome: "Maria Souza",
      aceite: false,
    });
    assert.ok(semAceite.erro);

    const semOpcao = await confirmarEntrega(link.token, {
      opcao: "",
      nome: "Maria Souza",
      aceite: true,
    });
    assert.ok(semOpcao.erro);

    const semNome = await confirmarEntrega(link.token, {
      opcao: "sem_divergencia",
      nome: "ab",
      aceite: true,
    });
    assert.ok(semNome.erro);
  });

  it("bloqueia confirmacao duplicada", async () => {
    const { reserva } = await cenarioKit();
    const link = await gerarComprovanteEntrega(reserva, 1, 1);
    assert.ok(link.ok);
    if (!link.ok) return;

    const primeira = await confirmarEntrega(link.token, {
      opcao: "sem_divergencia",
      nome: "Maria Souza",
      aceite: true,
    });
    assert.ok(primeira.ok);

    const segunda = await confirmarEntrega(link.token, {
      opcao: "avaria",
      nome: "Outra Pessoa",
      observacao: "Tentativa duplicada",
      aceite: true,
    });
    assert.ok(segunda.erro);

    const c = await comprovantePorId(link.id, 1);
    assert.equal(c!.receiver_name, "Maria Souza");
    assert.equal(c!.outcome, "sem_divergencia");
  });

  it("link anterior e invalidado ao gerar outro (sem confirmacao dupla)", async () => {
    const { reserva } = await cenarioKit();
    const primeiro = await gerarComprovanteEntrega(reserva, 1, 1);
    const segundo = await gerarComprovanteEntrega(reserva, 1, 1);
    assert.ok(primeiro.ok && segundo.ok);
    if (!primeiro.ok || !segundo.ok) return;

    const antigo = await comprovantePorToken(primeiro.token);
    assert.equal(antigo.status, "cancelado");

    const r = await confirmarEntrega(primeiro.token, {
      opcao: "sem_divergencia",
      nome: "Maria Souza",
      aceite: true,
    });
    assert.ok(r.erro);

    const ok = await confirmarEntrega(segundo.token, {
      opcao: "sem_divergencia",
      nome: "Maria Souza",
      aceite: true,
    });
    assert.ok(ok.ok, ok.erro);
  });

  it("recusa confirmacao apos a expiracao", async () => {
    const { reserva } = await cenarioKit();
    const link = await gerarComprovanteEntrega(reserva, 1, 1);
    assert.ok(link.ok);
    if (!link.ok) return;
    await run(`UPDATE delivery_receipts SET expires_at = '2000-01-01T23:59:59' WHERE id = ?`, [link.id]);

    const r = await confirmarEntrega(link.token, {
      opcao: "sem_divergencia",
      nome: "Maria Souza",
      aceite: true,
    });
    assert.ok(r.erro);
    const c = await comprovantePorId(link.id, 1);
    assert.equal(c!.status, "pendente");
  });

  it("nao toca financeiro, quantidades nem status da reserva", async () => {
    const { reserva } = await cenarioKit();
    const antes = await one<any>(`SELECT status, total_cents, items_cents FROM reservations WHERE id = ?`, [reserva]);
    const link = await gerarComprovanteEntrega(reserva, 1, 1);
    assert.ok(link.ok);
    if (!link.ok) return;
    await confirmarEntrega(link.token, { opcao: "sem_divergencia", nome: "Maria Souza", aceite: true });

    const depois = await one<any>(`SELECT status, total_cents, items_cents FROM reservations WHERE id = ?`, [reserva]);
    assert.deepEqual(depois, antes);
    const pagamentos = await all(`SELECT id FROM payments WHERE reservation_id = ?`, [reserva]);
    assert.equal(pagamentos.length, 0);
  });
});

describe("painel, estados e historico", () => {
  it("estado passa de link gerado para aguardando confirmacao ao abrir", async () => {
    const { reserva } = await cenarioKit();
    const link = await gerarComprovanteEntrega(reserva, 1, 1);
    assert.ok(link.ok);
    if (!link.ok) return;

    const pendente = await comprovantePorId(link.id, 1);
    assert.equal(estadoDoComprovante(pendente), "link_gerado");

    const aberto = await comprovantePorToken(link.token);
    await marcarVisualizado(aberto);
    const depois = await comprovantePorId(link.id, 1);
    assert.equal(estadoDoComprovante(depois), "aguardando_confirmacao");
  });

  it("comprovante confirmado permanece intacto ao gerar um novo link", async () => {
    const { reserva } = await cenarioKit();
    const primeiro = await gerarComprovanteEntrega(reserva, 1, 1);
    assert.ok(primeiro.ok);
    if (!primeiro.ok) return;
    await confirmarEntrega(primeiro.token, {
      opcao: "avaria",
      nome: "Maria Souza",
      observacao: "Mesa riscada.",
      aceite: true,
    });
    const antes = await comprovantePorId(primeiro.id, 1);

    const segundo = await gerarComprovanteEntrega(reserva, 1, 1);
    assert.ok(segundo.ok);
    if (!segundo.ok) return;

    const lista = await comprovantesDaReserva(reserva, 1);
    assert.equal(lista.length, 2);
    const depois = await comprovantePorId(primeiro.id, 1);
    assert.equal(depois!.status, "confirmado");
    assert.equal(depois!.outcome, "avaria");
    assert.equal(depois!.notes, "Mesa riscada.");
    assert.equal(depois!.document_hash, antes!.document_hash);
  });

  it("isolamento: outra empresa nao le o comprovante", async () => {
    await run(`INSERT INTO companies (id, name, active) VALUES (2, 'Outra Empresa', 1)`);
    const { reserva } = await cenarioKit();
    const link = await gerarComprovanteEntrega(reserva, 1, 1);
    assert.ok(link.ok);
    if (!link.ok) return;

    assert.equal(await comprovantePorId(link.id, 2), undefined);
    assert.deepEqual(await itensDoComprovante(link.id, 2), []);
    assert.deepEqual(await comprovantesDaReserva(reserva, 2), []);
  });
});
