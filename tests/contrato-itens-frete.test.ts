/**
 * {{itens_com_frete}} — itens da reserva COM o serviço de frete.
 *
 * Regras cobertas:
 *   - {{itens}} continua EXATAMENTE como sempre foi (mesmas linhas, mesmo
 *     formato de pontos, mesmo conteudo) — modelos antigos nao mudam;
 *   - {{itens_com_frete}} lista os itens (quantidade, produto, valor), o
 *     serviço de frete quando contratado e o total;
 *   - reserva sem frete nao inventa linha de frete;
 *   - {{valor_total}} ja inclui o frete (auditoria da soma feita aqui);
 *   - vale nos dois modelos (impressao e digital) e nos dois formatos (texto
 *     puro e HTML).
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createTestDb } from "./helpers/d1.ts";
import { insert, one } from "../src/lib/db.ts";
import { setSettings } from "../src/lib/settings.ts";
import {
  buildContractBody,
  buildContractBodyDigital,
  itensComFreteHtml,
  itensComFreteTexto,
  linhasItensComFrete,
} from "../src/lib/contracts.ts";
import { recalcReservation } from "../src/lib/reservations.ts";
import { money } from "../src/lib/format.ts";

let seq = 0;
let cliente = 0;
let kit = 0;
let mesa = 0;

/** Reserva com 10 kits + 2 mesas e, opcionalmente, frete. */
async function reserva(freightCents = 3000): Promise<number> {
  seq++;
  const id = await insert(
    `INSERT INTO reservations (number, customer_id, status, event_date, freight_cents)
     VALUES (?,?,'confirmada','2026-10-10',?)`,
    [`LIMA-${String(seq).padStart(3, "0")}`, cliente, freightCents],
  );
  await insert(
    `INSERT INTO reservation_items (reservation_id, product_id, qty, unit_price_cents) VALUES (?,?,10,1200)`,
    [id, kit],
  );
  await insert(
    `INSERT INTO reservation_items (reservation_id, product_id, qty, unit_price_cents) VALUES (?,?,2,2000)`,
    [id, mesa],
  );
  // fonte unica dos totais da plataforma: itens + frete (+ demais servicos)
  await recalcReservation(id);
  return id;
}

beforeEach(async () => {
  createTestDb();
  seq = 0;
  cliente = await insert(`INSERT INTO customers (name, phone) VALUES ('Joao da Silva','11999990000')`);
  kit = await insert(`INSERT INTO products (code, name) VALUES ('P-KIT','Kits de mesa com 4 cadeiras')`);
  mesa = await insert(`INSERT INTO products (code, name) VALUES ('P-MESA','Mesas avulsas')`);
  await setSettings({ contract_template: "{{itens}}", contract_template_digital: "{{itens}}" });
});

describe("auditoria do total", () => {
  it("total_cents da reserva soma os itens e o frete", async () => {
    const r = await reserva(3000);
    const row = await one<any>(`SELECT items_cents, freight_cents, total_cents FROM reservations WHERE id = ?`, [r]);
    assert.equal(row.items_cents, 16000, "10 x 12,00 + 2 x 20,00");
    assert.equal(row.freight_cents, 3000);
    assert.equal(row.total_cents, 19000, "total JA inclui o frete");
  });

  it("{{valor_total}} apresenta o total com frete", async () => {
    const r = await reserva(3000);
    await setSettings({ contract_template: "TOTAL: {{valor_total}}" });
    const corpo = await buildContractBody(r, "CTR-001");
    assert.equal(corpo, `TOTAL: ${money(19000)}`);
  });
});

describe("{{itens}} permanece intacta", () => {
  it("modelo so com {{itens}} gera exatamente o texto de sempre", async () => {
    const r = await reserva(3000);
    const corpo = await buildContractBody(r, "CTR-001");
    const esperado = [
      `- 10 x Kits de mesa com 4 cadeiras .......... ${money(12000)}`,
      `- 2 x Mesas avulsas .......... ${money(4000)}`,
    ].join("\n");
    assert.equal(corpo, esperado, "sem titulo, sem frete, sem total: igual ao modelo antigo");
    assert.ok(!corpo.includes("ITENS DA RESERVA"));
    assert.ok(!corpo.includes("Serviço de frete"));
  });
});

describe("{{itens_com_frete}} em texto puro", () => {
  it("lista itens, frete e total", async () => {
    const r = await reserva(3000);
    await setSettings({ contract_template: "{{itens_com_frete}}" });
    const corpo = await buildContractBody(r, "CTR-001");
    assert.equal(
      corpo,
      [
        "ITENS DA RESERVA",
        "",
        `- 10 x Kits de mesa com 4 cadeiras — ${money(12000)}`,
        `- 2 x Mesas avulsas — ${money(4000)}`,
        `- Serviço de frete — ${money(3000)}`,
        "",
        `Total: ${money(19000)}`,
      ].join("\n"),
    );
  });

  it("reserva sem frete nao ganha linha de frete", async () => {
    const r = await reserva(0);
    await setSettings({ contract_template: "{{itens_com_frete}}" });
    const corpo = await buildContractBody(r, "CTR-001");
    assert.ok(!corpo.includes("Serviço de frete"), "sem frete contratado, sem linha de frete");
    assert.ok(corpo.includes(`Total: ${money(16000)}`), "total sem frete");
  });

  it("as duas variaveis convivem no mesmo modelo", async () => {
    const r = await reserva(3000);
    await setSettings({ contract_template: "ITENS SIMPLES\n{{itens}}\n\n{{itens_com_frete}}" });
    const corpo = await buildContractBody(r, "CTR-001");
    assert.ok(corpo.includes(`- 10 x Kits de mesa com 4 cadeiras .......... ${money(12000)}`), "{{itens}} no formato antigo");
    assert.ok(corpo.includes("ITENS DA RESERVA"), "{{itens_com_frete}} com titulo");
    assert.ok(corpo.includes(`- Serviço de frete — ${money(3000)}`), "frete listado");
    assert.ok(corpo.includes(`Total: ${money(19000)}`), "total com frete");
    assert.ok(!corpo.includes("{{"), "nenhuma variavel sobrou");
  });

  it("quantidades diferentes sao respeitadas", async () => {
    const r = await reserva(1500);
    // troca a quantidade da mesa para 3 e recalcula pela regra do sistema
    await insert(`UPDATE reservation_items SET qty = 3 WHERE product_id = ? AND reservation_id = ?`, [mesa, r]);
    await recalcReservation(r);
    await setSettings({ contract_template: "{{itens_com_frete}}" });
    const corpo = await buildContractBody(r, "CTR-001");
    assert.ok(corpo.includes(`- 3 x Mesas avulsas — ${money(6000)}`), "3 mesas");
    assert.ok(corpo.includes(`- 10 x Kits de mesa com 4 cadeiras — ${money(12000)}`), "10 kits");
    assert.ok(corpo.includes(`Total: ${money(19500)}`), "16000 + 6000 - 4000 + 1500");
  });

  it("sem itens nem frete a variavel sai vazia (nunca vira linha de preenchimento)", async () => {
    assert.equal(itensComFreteTexto([], 0, 0), "");
  });
});

describe("{{itens_com_frete}} no modelo formatado (HTML)", () => {
  it("lista em <ul> e total em negrito", async () => {
    const r = await reserva(3000);
    await setSettings({ contract_template: "<p>{{itens_com_frete}}</p>", contract_template_digital: "<p>{{itens_com_frete}}</p>" });
    const corpo = await buildContractBody(r, "CTR-001");
    assert.ok(corpo.includes("<p><b>ITENS DA RESERVA</b></p>"), "titulo em negrito");
    assert.ok(corpo.includes(`<li>10 x Kits de mesa com 4 cadeiras — ${money(12000)}</li>`), "item em lista");
    assert.ok(corpo.includes(`<li>Serviço de frete — ${money(3000)}</li>`), "frete em lista");
    assert.ok(corpo.includes(`<b>Total: ${money(19000)}</b>`), "total em negrito");
  });

  it("html puro da variavel tambem e seguro sozinho", () => {
    const html = itensComFreteHtml([{ qty: 1, product_name: "Mesa", subtotal_cents: 5000 }], 0, 5000);
    assert.equal(html, `<p><b>ITENS DA RESERVA</b></p><ul><li>1 x Mesa — ${money(5000)}</li></ul><p><b>Total: ${money(5000)}</b></p>`);
  });
});

describe("{{itens_com_frete}} no contrato digital", () => {
  it("o link publico usa a mesma variavel e o mesmo total", async () => {
    const r = await reserva(3000);
    await setSettings({
      contract_template: "{{itens}}",
      contract_template_digital: "DIGITAL\n{{itens_com_frete}}",
    });
    const corpo = await buildContractBodyDigital(r, "CTR-001", 1);
    assert.ok(corpo.includes("DIGITAL"));
    assert.ok(corpo.includes(`- Serviço de frete — ${money(3000)}`));
    assert.ok(corpo.includes(`Total: ${money(19000)}`));
  });
});

describe("linhas de frete", () => {
  it("frete zero ou negativo nao entra na lista", () => {
    const itens = [{ qty: 1, product_name: "Mesa", subtotal_cents: 1000 }];
    assert.deepEqual(linhasItensComFrete(itens, 0), [`1 x Mesa — ${money(1000)}`]);
    assert.deepEqual(linhasItensComFrete(itens, -10), [`1 x Mesa — ${money(1000)}`]);
  });
});
