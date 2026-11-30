/**
 * Composicao quantitativa dos kits em {{itens}} e {{itens_com_frete}}.
 *
 * Regras cobertas:
 *   - o kit mostra a composicao contratada na MESMA linha, entre parenteses:
 *     "10 x Kit Mesa (10 Mesa e 40 Cadeira)";
 *   - cada kit mostra a propria composicao, sem agrupar com outro kit;
 *   - produto comum continua exatamente como antes (sem parenteses);
 *   - a composicao vem do retrato da reserva (reservation_item_components):
 *     alterar o cadastro do kit depois NAO muda reservas antigas;
 *   - reserva sem composicao gravada nao inventa composicao;
 *   - nada de valor muda: subtotais, total e frete ficam iguais;
 *   - vale nos dois formatos (texto puro e HTML), no modelo de impressao e no
 *     digital.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createTestDb } from "./helpers/d1.ts";
import { insert, one, run } from "../src/lib/db.ts";
import { setSettings } from "../src/lib/settings.ts";
import {
  buildContractBody,
  buildContractBodyDigital,
  itensComFreteTexto,
  linhasItensComFrete,
  nomeItemContrato,
} from "../src/lib/contracts.ts";
import { recalcReservation } from "../src/lib/reservations.ts";
import { money } from "../src/lib/format.ts";

let seq = 0;
let cliente = 0;

/** Cria um produto (e sua composicao, quando kit) e devolve o id. */
async function produto(nome: string, kind: "simples" | "kit" = "simples") {
  return await insert(`INSERT INTO products (code, name, kind) VALUES (?,?,?)`, [
    `P-${String(++seq).padStart(3, "0")}`,
    nome,
    kind,
  ]);
}

async function compor(kitId: number, partes: { product_id: number; quantity: number }[]) {
  for (const p of partes) {
    await insert(
      `INSERT INTO product_components (parent_product_id, component_product_id, quantity) VALUES (?,?,?)`,
      [kitId, p.product_id, p.quantity],
    );
  }
}

/**
 * Reserva com os itens informados, gravando a fotografia da composicao como o
 * writeRental faz (produto simples: linha 1:1; kit: uma linha por componente,
 * com qty = qty do item x quantidade por unidade).
 */
async function reserva(
  itens: { product_id: number; qty: number; unit_price_cents: number; componentes?: { product_id: number; qty_per_unit: number }[] }[],
  freightCents = 0,
): Promise<number> {
  const numero = `KIT-${String(++seq).padStart(3, "0")}`;
  const id = await insert(
    `INSERT INTO reservations (number, customer_id, status, event_date, freight_cents)
     VALUES (?,?,'confirmada','2026-10-10',?)`,
    [numero, cliente, freightCents],
  );
  for (const item of itens) {
    const itemId = await insert(
      `INSERT INTO reservation_items (reservation_id, product_id, qty, unit_price_cents) VALUES (?,?,?,?)`,
      [id, item.product_id, item.qty, item.unit_price_cents],
    );
    if (item.componentes) {
      for (const c of item.componentes) {
        await insert(
          `INSERT INTO reservation_item_components (reservation_id, reservation_item_id, product_id, qty_per_unit, qty)
           VALUES (?,?,?,?,?)`,
          [id, itemId, c.product_id, c.qty_per_unit, c.qty_per_unit * item.qty],
        );
      }
    } else {
      // produto simples: retrato 1:1 do proprio produto
      await insert(
        `INSERT INTO reservation_item_components (reservation_id, reservation_item_id, product_id, qty_per_unit, qty)
         VALUES (?,?,?,1,?)`,
        [id, itemId, item.product_id, item.qty],
      );
    }
  }
  await recalcReservation(id);
  return id;
}

beforeEach(async () => {
  createTestDb();
  seq = 0;
  cliente = await insert(`INSERT INTO customers (name, phone) VALUES ('Joao da Silva','11999990000')`);
  await setSettings({ contract_template: "{{itens}}", contract_template_digital: "{{itens}}" });
});

describe("composicao de um unico kit", () => {
  it("mostra a composicao na mesma linha, com as quantidades totais", async () => {
    const mesa = await produto("Mesa");
    const cadeira = await produto("Cadeira");
    const kit = await produto("Kit Mesa + Cadeiras", "kit");
    await compor(kit, [
      { product_id: mesa, quantity: 1 },
      { product_id: cadeira, quantity: 4 },
    ]);
    const r = await reserva([
      {
        product_id: kit,
        qty: 10,
        unit_price_cents: 1200,
        componentes: [
          { product_id: mesa, qty_per_unit: 1 },
          { product_id: cadeira, qty_per_unit: 4 },
        ],
      },
    ]);

    const corpo = await buildContractBody(r, "CTR-001");
    assert.equal(corpo, `- 10 x Kit Mesa + Cadeiras (10 Mesa e 40 Cadeira) .......... ${money(12000)}`);
  });

  it("quantidade unitaria de kit", async () => {
    const mesa = await produto("Mesa");
    const cadeira = await produto("Cadeira");
    const kit = await produto("Kit Mesa + Cadeiras", "kit");
    await compor(kit, [
      { product_id: mesa, quantity: 1 },
      { product_id: cadeira, quantity: 4 },
    ]);
    const r = await reserva([
      {
        product_id: kit,
        qty: 1,
        unit_price_cents: 5000,
        componentes: [
          { product_id: mesa, qty_per_unit: 1 },
          { product_id: cadeira, qty_per_unit: 4 },
        ],
      },
    ]);
    const corpo = await buildContractBody(r, "CTR-001");
    assert.equal(corpo, `- 1 x Kit Mesa + Cadeiras (1 Mesa e 4 Cadeira) .......... ${money(5000)}`);
  });

  it("grandes quantidades", async () => {
    const mesa = await produto("Mesa");
    const cadeira = await produto("Cadeira");
    const kit = await produto("Kit Mesa + Cadeiras", "kit");
    await compor(kit, [
      { product_id: mesa, quantity: 2 },
      { product_id: cadeira, quantity: 8 },
    ]);
    const r = await reserva([
      {
        product_id: kit,
        qty: 250,
        unit_price_cents: 3000,
        componentes: [
          { product_id: mesa, qty_per_unit: 2 },
          { product_id: cadeira, qty_per_unit: 8 },
        ],
      },
    ]);
    const corpo = await buildContractBody(r, "CTR-001");
    assert.ok(corpo.includes("250 x Kit Mesa + Cadeiras (500 Mesa e 2000 Cadeira)"));
    assert.ok(corpo.includes(`.......... ${money(750000)}`), "valor do item inalterado");
  });
});

describe("varios kits e produtos comuns", () => {
  it("cada kit mostra a propria composicao, sem agrupar", async () => {
    const mesa = await produto("Mesa");
    const cadeira = await produto("Cadeira");
    const kit4 = await produto("Kit Mesa + 4 Cadeiras", "kit");
    const kit6 = await produto("Kit Mesa + 6 Cadeiras", "kit");
    await compor(kit4, [
      { product_id: mesa, quantity: 1 },
      { product_id: cadeira, quantity: 4 },
    ]);
    await compor(kit6, [
      { product_id: mesa, quantity: 1 },
      { product_id: cadeira, quantity: 6 },
    ]);
    const r = await reserva([
      {
        product_id: kit4,
        qty: 10,
        unit_price_cents: 1200,
        componentes: [
          { product_id: mesa, qty_per_unit: 1 },
          { product_id: cadeira, qty_per_unit: 4 },
        ],
      },
      {
        product_id: kit6,
        qty: 5,
        unit_price_cents: 1500,
        componentes: [
          { product_id: mesa, qty_per_unit: 1 },
          { product_id: cadeira, qty_per_unit: 6 },
        ],
      },
    ]);

    const corpo = await buildContractBody(r, "CTR-001");
    assert.equal(
      corpo,
      [
        `- 10 x Kit Mesa + 4 Cadeiras (10 Mesa e 40 Cadeira) .......... ${money(12000)}`,
        `- 5 x Kit Mesa + 6 Cadeiras (5 Mesa e 30 Cadeira) .......... ${money(7500)}`,
      ].join("\n"),
    );
  });

  it("kits e produtos comuns convivem; produto comum nao ganha parenteses", async () => {
    const mesa = await produto("Mesa");
    const cadeira = await produto("Cadeira");
    const kit = await produto("Kit Mesa + Cadeiras", "kit");
    await compor(kit, [
      { product_id: mesa, quantity: 1 },
      { product_id: cadeira, quantity: 4 },
    ]);
    const r = await reserva([
      {
        product_id: kit,
        qty: 3,
        unit_price_cents: 1200,
        componentes: [
          { product_id: mesa, qty_per_unit: 1 },
          { product_id: cadeira, qty_per_unit: 4 },
        ],
      },
      { product_id: mesa, qty: 2, unit_price_cents: 2000 },
    ]);
    const corpo = await buildContractBody(r, "CTR-001");
    assert.equal(
      corpo,
      [
        `- 3 x Kit Mesa + Cadeiras (3 Mesa e 12 Cadeira) .......... ${money(3600)}`,
        `- 2 x Mesa .......... ${money(4000)}`,
      ].join("\n"),
    );
  });

  it("reserva so com produtos comuns continua identica", async () => {
    const mesa = await produto("Mesa");
    const cadeira = await produto("Cadeira");
    const r = await reserva([
      { product_id: mesa, qty: 2, unit_price_cents: 2000 },
      { product_id: cadeira, qty: 4, unit_price_cents: 500 },
    ]);
    const corpo = await buildContractBody(r, "CTR-001");
    assert.equal(
      corpo,
      [`- 2 x Mesa .......... ${money(4000)}`, `- 4 x Cadeira .......... ${money(2000)}`].join("\n"),
    );
    assert.ok(!corpo.includes("("), "nenhum parenteses aparece");
  });
});

describe("{{itens_com_frete}}", () => {
  it("leva a composicao do kit e mantem o frete e o total", async () => {
    const mesa = await produto("Mesa");
    const cadeira = await produto("Cadeira");
    const kit = await produto("Kit Mesa + Cadeiras", "kit");
    await compor(kit, [
      { product_id: mesa, quantity: 1 },
      { product_id: cadeira, quantity: 4 },
    ]);
    const r = await reserva(
      [
        {
          product_id: kit,
          qty: 10,
          unit_price_cents: 1200,
          componentes: [
            { product_id: mesa, qty_per_unit: 1 },
            { product_id: cadeira, qty_per_unit: 4 },
          ],
        },
        { product_id: mesa, qty: 2, unit_price_cents: 2000 },
      ],
      3000,
    );
    await setSettings({ contract_template: "{{itens_com_frete}}" });
    const corpo = await buildContractBody(r, "CTR-001");
    assert.equal(
      corpo,
      [
        "ITENS DA RESERVA",
        "",
        `- 10 x Kit Mesa + Cadeiras (10 Mesa e 40 Cadeira) — ${money(12000)}`,
        `- 2 x Mesa — ${money(4000)}`,
        `- Serviço de frete — ${money(3000)}`,
        "",
        `Total: ${money(19000)}`,
      ].join("\n"),
    );
  });

  it("reserva sem frete nao ganha linha de frete", async () => {
    const mesa = await produto("Mesa");
    const kit = await produto("Kit Mesa", "kit");
    await compor(kit, [{ product_id: mesa, quantity: 1 }]);
    const r = await reserva(
      [
        {
          product_id: kit,
          qty: 2,
          unit_price_cents: 1000,
          componentes: [{ product_id: mesa, qty_per_unit: 1 }],
        },
      ],
      0,
    );
    await setSettings({ contract_template: "{{itens_com_frete}}" });
    const corpo = await buildContractBody(r, "CTR-001");
    assert.ok(!corpo.includes("Serviço de frete"));
    assert.ok(corpo.includes("- 2 x Kit Mesa (2 Mesa)"));
    assert.ok(corpo.includes(`Total: ${money(2000)}`));
  });
});

describe("formato HTML (modelo formatado) e contrato digital", () => {
  it("{{itens}} em HTML traz a composicao em cada <li>", async () => {
    const mesa = await produto("Mesa");
    const cadeira = await produto("Cadeira");
    const kit = await produto("Kit Mesa + Cadeiras", "kit");
    await compor(kit, [
      { product_id: mesa, quantity: 1 },
      { product_id: cadeira, quantity: 4 },
    ]);
    const r = await reserva([
      {
        product_id: kit,
        qty: 10,
        unit_price_cents: 1200,
        componentes: [
          { product_id: mesa, qty_per_unit: 1 },
          { product_id: cadeira, qty_per_unit: 4 },
        ],
      },
    ]);
    await setSettings({ contract_template: "<p>{{itens}}</p>" });
    const corpo = await buildContractBody(r, "CTR-001");
    assert.ok(corpo.includes(`<li>10 x Kit Mesa + Cadeiras (10 Mesa e 40 Cadeira) .......... ${money(12000)}</li>`));
  });

  it("{{itens_com_frete}} em HTML traz a composicao em cada <li>", async () => {
    const mesa = await produto("Mesa");
    const kit = await produto("Kit Mesa", "kit");
    await compor(kit, [{ product_id: mesa, quantity: 3 }]);
    const r = await reserva(
      [
        {
          product_id: kit,
          qty: 4,
          unit_price_cents: 900,
          componentes: [{ product_id: mesa, qty_per_unit: 3 }],
        },
      ],
      2000,
    );
    await setSettings({ contract_template: "<p>{{itens_com_frete}}</p>" });
    const corpo = await buildContractBody(r, "CTR-001");
    assert.ok(corpo.includes(`<li>4 x Kit Mesa (12 Mesa) — ${money(3600)}</li>`));
    assert.ok(corpo.includes(`<li>Serviço de frete — ${money(2000)}</li>`));
  });

  it("contrato digital usa a mesma composicao", async () => {
    const mesa = await produto("Mesa");
    const cadeira = await produto("Cadeira");
    const kit = await produto("Kit Mesa + Cadeiras", "kit");
    await compor(kit, [
      { product_id: mesa, quantity: 1 },
      { product_id: cadeira, quantity: 4 },
    ]);
    const r = await reserva([
      {
        product_id: kit,
        qty: 7,
        unit_price_cents: 1200,
        componentes: [
          { product_id: mesa, qty_per_unit: 1 },
          { product_id: cadeira, qty_per_unit: 4 },
        ],
      },
    ]);
    await setSettings({
      contract_template: "{{itens}}",
      contract_template_digital: "DIGITAL\n{{itens_com_frete}}",
    });
    const corpo = await buildContractBodyDigital(r, "CTR-001", 1);
    assert.ok(corpo.includes("DIGITAL"));
    assert.ok(corpo.includes("- 7 x Kit Mesa + Cadeiras (7 Mesa e 28 Cadeira) —"));
  });
});

describe("composicao historica", () => {
  it("alterar o cadastro do kit depois nao mexe em reserva antiga", async () => {
    const mesa = await produto("Mesa");
    const cadeira = await produto("Cadeira");
    const kit = await produto("Kit Mesa + Cadeiras", "kit");
    await compor(kit, [
      { product_id: mesa, quantity: 1 },
      { product_id: cadeira, quantity: 4 },
    ]);
    const r = await reserva([
      {
        product_id: kit,
        qty: 10,
        unit_price_cents: 1200,
        componentes: [
          { product_id: mesa, qty_per_unit: 1 },
          { product_id: cadeira, qty_per_unit: 4 },
        ],
      },
    ]);

    // receita do kit muda no cadastro: agora sao 6 cadeiras por kit
    await run(`UPDATE product_components SET quantity = 6 WHERE parent_product_id = ? AND component_product_id = ?`, [
      kit,
      cadeira,
    ]);

    const corpo = await buildContractBody(r, "CTR-001");
    assert.ok(corpo.includes("(10 Mesa e 40 Cadeira)"), "mantem a composicao contratada");
    assert.ok(!corpo.includes("60 Cadeira"), "nao aplica a receita nova");
  });

  it("reserva sem composicao gravada nao inventa composicao", async () => {
    const mesa = await produto("Mesa");
    const kit = await produto("Kit Mesa", "kit");
    await compor(kit, [{ product_id: mesa, quantity: 2 }]);
    const r = await reserva([
      {
        product_id: kit,
        qty: 3,
        unit_price_cents: 1000,
        componentes: [{ product_id: mesa, qty_per_unit: 2 }],
      },
    ]);
    // reserva legada: nenhum retrato de composicao
    await run(`DELETE FROM reservation_item_components WHERE reservation_id = ?`, [r]);

    const corpo = await buildContractBody(r, "CTR-001");
    assert.equal(corpo, `- 3 x Kit Mesa .......... ${money(3000)}`);
  });
});

describe("valores financeiros nao mudam", () => {
  it("subtotais, total e frete ficam iguais aos de antes da melhoria", async () => {
    const mesa = await produto("Mesa");
    const cadeira = await produto("Cadeira");
    const kit = await produto("Kit Mesa + Cadeiras", "kit");
    await compor(kit, [
      { product_id: mesa, quantity: 1 },
      { product_id: cadeira, quantity: 4 },
    ]);
    const r = await reserva(
      [
        {
          product_id: kit,
          qty: 10,
          unit_price_cents: 1200,
          componentes: [
            { product_id: mesa, qty_per_unit: 1 },
            { product_id: cadeira, qty_per_unit: 4 },
          ],
        },
        { product_id: mesa, qty: 2, unit_price_cents: 2000 },
      ],
      3000,
    );
    const row = await one<any>(`SELECT items_cents, freight_cents, total_cents FROM reservations WHERE id = ?`, [r]);
    assert.equal(row.items_cents, 16000, "10 x 12,00 + 2 x 20,00");
    assert.equal(row.freight_cents, 3000);
    assert.equal(row.total_cents, 19000);
    // a composicao nao cria item cobrado: continuam 2 linhas comerciais
    const itens = await one<any>(`SELECT COUNT(*) AS n FROM reservation_items WHERE reservation_id = ?`, [r]);
    assert.equal(itens.n, 2);
  });
});

describe("formatacao pura", () => {
  it("nomeItemContrato", () => {
    assert.equal(nomeItemContrato("Mesa"), "Mesa");
    assert.equal(nomeItemContrato("Mesa", []), "Mesa");
    assert.equal(nomeItemContrato("Mesa", [{ name: "Pé", qty: 0 }]), "Mesa");
    assert.equal(
      nomeItemContrato("Kit", [
        { name: "Mesa", qty: 10 },
        { name: "Cadeira", qty: 40 },
      ]),
      "Kit (10 Mesa e 40 Cadeira)",
    );
    assert.equal(nomeItemContrato("Kit", [{ name: "Mesa", qty: 3 }]), "Kit (3 Mesa)");
  });

  it("linhasItensComFrete aceita item com e sem composicao", () => {
    assert.deepEqual(
      linhasItensComFrete(
        [
          { qty: 2, product_name: "Kit", subtotal_cents: 1000, componentes: [{ name: "Mesa", qty: 6 }] },
          { qty: 1, product_name: "Mesa", subtotal_cents: 500 },
        ],
        0,
      ),
      [`2 x Kit (6 Mesa) — ${money(1000)}`, `1 x Mesa — ${money(500)}`],
    );
  });

  it("texto de {{itens_com_frete}} sem itens sai vazio", () => {
    assert.equal(itensComFreteTexto([], 0, 0), "");
  });
});
