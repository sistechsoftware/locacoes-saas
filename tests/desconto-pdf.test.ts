/**
 * DESCONTOS NOS PDFs DE ORCAMENTO E RESERVA.
 *
 * Exercita a composicao financeira compartilhada (lib/documento-financeiro)
 * sobre registros REAIS gravados no SQLite de teste e recalculados pelas
 * funcoes do sistema (recalcQuote/recalcReservation), nos dois documentos:
 *
 *  1. sem desconto
 *  2. desconto geral em percentual
 *  3. desconto geral em valor fixo
 *  4. desconto em um item
 *  5. descontos em varios itens
 *  6. desconto nos itens + desconto geral simultaneos
 *  7. quantidades e periodos diferentes (diarias)
 *  8. kits e produtos individuais
 *  9. frete e outros servicos
 * 10. reserva antiga, gravada antes da melhoria
 *
 * O dinheiro continua sendo o persistido: os testes conferem que o PDF le os
 * mesmos valores da tela/banco, sem aplicar desconto duas vezes.
 */
import { describe, it, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import Module from "node:module";
import { createTestDb, resetTestDb } from "./helpers/d1.ts";
import { all, insert, one } from "../src/lib/db.ts";
import { money } from "../src/lib/format.ts";
import {
  itemFinanceiro,
  linhasServicoDocumento,
  resumoFinanceiroDocumento,
} from "../src/lib/documento-financeiro.ts";

/* Scaffold do Next: reservations.ts importa server-only. */
const carregarOriginal = (Module as any)._load;
(Module as any)._load = function (request: string) {
  if (request === "server-only") return {};
  if (request === "next/headers") {
    return {
      cookies: async () => ({ get: () => undefined, set: () => {}, delete: () => {} }),
      headers: async () => new Map(),
    };
  }
  if (request === "next/cache") return { revalidatePath: () => {}, revalidateTag: () => {} };
  return carregarOriginal.apply(this, arguments as any);
};

type Tabela = "quotes" | "reservations";

type ItemCaso = {
  product_id?: number;
  qty: number;
  unit_price_cents: number;
  discount_cents?: number;
  discount_expr?: string | null;
  pricing_mode?: "fixo" | "diaria";
  period_qty?: number;
};

let seq = 0;

async function inserirDocumento(
  tabela: Tabela,
  opts: { header?: Record<string, any>; items: ItemCaso[] },
) {
  const { recalcQuote, recalcReservation } = await import("../src/lib/reservations.ts");
  seq += 1;
  const h = opts.header ?? {};
  const numero = `${tabela === "quotes" ? "ORC" : "RES"}-DESC-${seq}`;
  const id = await insert(
    `INSERT INTO ${tabela}
       (number, customer_id, status, event_date, delivery_at, pickup_at, company_id,
        freight_cents, assembly_cents, disassembly_cents, other_cents,
        discount_cents, discount_expr)
     VALUES (?,1,?,?,?,?,1,?,?,?,?,?,?)`,
    [
      numero,
      tabela === "quotes" ? "rascunho" : "confirmada",
      "2026-11-10",
      "2026-11-10T08:00",
      "2026-11-11T18:00",
      h.freight_cents ?? 0,
      h.assembly_cents ?? 0,
      h.disassembly_cents ?? 0,
      h.other_cents ?? 0,
      h.discount_cents ?? 0,
      h.discount_expr ?? null,
    ],
  );
  const itemTable = tabela === "quotes" ? "quote_items" : "reservation_items";
  const fk = tabela === "quotes" ? "quote_id" : "reservation_id";
  for (const i of opts.items) {
    await insert(
      `INSERT INTO ${itemTable}
         (${fk}, product_id, qty, unit_price_cents, discount_cents, discount_expr,
          pricing_mode, period_qty, company_id)
       VALUES (?,?,?,?,?,?,?,?,1)`,
      [
        id,
        i.product_id ?? 1,
        i.qty,
        i.unit_price_cents,
        i.discount_cents ?? 0,
        i.discount_expr ?? null,
        i.pricing_mode ?? "fixo",
        i.period_qty ?? 1,
      ],
    );
  }
  if (tabela === "quotes") await recalcQuote(id);
  else await recalcReservation(id);
  return await lerDocumento(tabela, id);
}

async function lerDocumento(tabela: Tabela, id: number) {
  const doc = await one<any>(`SELECT * FROM ${tabela} WHERE id = ?`, [id]);
  const itemTable = tabela === "quotes" ? "quote_items" : "reservation_items";
  const fk = tabela === "quotes" ? "quote_id" : "reservation_id";
  const itens = await all<any>(`SELECT * FROM ${itemTable} WHERE ${fk} = ? ORDER BY id`, [id]);
  return {
    id,
    doc,
    itens,
    fichas: itens.map(itemFinanceiro),
    resumo: resumoFinanceiroDocumento(doc, itens),
  };
}

const R = (cents: number) => money(cents);

before(async () => {
  resetTestDb();
});

beforeEach(async () => {
  createTestDb();
  await insert(`INSERT INTO customers (id, name, phone, company_id) VALUES (1, 'Cliente PDF', '31999990000', 1)`);
  await insert(
    `INSERT INTO products (id, code, name, kind, total_qty, rent_price_cents, company_id)
     VALUES (1, 'MESA-PDF', 'Mesa', 'simples', 100, 5000, 1)`,
  );
  await insert(
    `INSERT INTO products (id, code, name, kind, total_qty, rent_price_cents, company_id)
     VALUES (2, 'KIT-PDF', 'Kit Mesa + Cadeiras', 'kit', 0, 15000, 1)`,
  );
  await insert(
    `INSERT INTO products (id, code, name, kind, total_qty, rent_price_cents, pricing_mode, company_id)
     VALUES (3, 'CAD-PDF', 'Cadeira', 'simples', 100, 2000, 'diaria', 1)`,
  );
});

describe("PDFs de orcamento e reserva — descontos", () => {
  it("1. reserva sem nenhum desconto: item e total iguais aos valores cheios", async () => {
    for (const tabela of ["quotes", "reservations"] as Tabela[]) {
      const { itens, fichas, resumo } = await inserirDocumento(tabela, {
        items: [{ qty: 2, unit_price_cents: 5000 }],
      });
      assert.equal(itens[0].subtotal_cents, 10000);
      assert.equal(fichas[0].valorOriginalCents, 10000);
      assert.equal(fichas[0].descontoCents, 0);
      assert.equal(fichas[0].valorFinalCents, 10000);
      assert.equal(fichas[0].temDesconto, false);
      assert.equal(resumo.temDescontoItens, false);
      assert.equal(resumo.temDescontoGeral, false);
      assert.equal(resumo.subtotalCents, 10000);
      assert.equal(resumo.totalCents, 10000, `${tabela}: total conferido com o banco`);
    }
  });

  it("2. desconto geral em percentual: subtotal, percentual e total final", async () => {
    for (const tabela of ["quotes", "reservations"] as Tabela[]) {
      const { doc, resumo } = await inserirDocumento(tabela, {
        header: { discount_cents: 1500, discount_expr: "10%" },
        items: [{ qty: 1, unit_price_cents: 15000 }],
      });
      assert.equal(resumo.subtotalCents, 15000);
      assert.equal(resumo.temDescontoGeral, true);
      assert.equal(resumo.temDescontoItens, false);
      assert.equal(resumo.descontoGeralCents, 1500);
      assert.equal(resumo.descontoGeralRotulo, `10% (${R(1500)})`);
      assert.equal(resumo.totalCents, 13500);
      assert.equal(doc.total_cents, 13500, `${tabela}: PDF usa o total persistido`);
    }
  });

  it("3. desconto geral em valor fixo: rotulo em dinheiro e total final", async () => {
    for (const tabela of ["quotes", "reservations"] as Tabela[]) {
      const { resumo } = await inserirDocumento(tabela, {
        header: { discount_cents: 2500, discount_expr: null },
        items: [{ qty: 1, unit_price_cents: 10000 }],
      });
      assert.equal(resumo.subtotalCents, 10000);
      assert.equal(resumo.descontoGeralCents, 2500);
      assert.equal(resumo.descontoGeralRotulo, R(2500));
      assert.equal(resumo.totalCents, 7500);
    }
  });

  it("4. desconto em apenas um item: original, desconto e valor final do item", async () => {
    for (const tabela of ["quotes", "reservations"] as Tabela[]) {
      const { fichas, resumo } = await inserirDocumento(tabela, {
        items: [{ qty: 2, unit_price_cents: 5000, discount_cents: 1000, discount_expr: null }],
      });
      assert.equal(fichas[0].valorOriginalCents, 10000);
      assert.equal(fichas[0].descontoCents, 1000);
      assert.equal(fichas[0].valorFinalCents, 9000);
      assert.equal(fichas[0].descontoRotulo, R(1000));
      assert.equal(resumo.temDescontoItens, true);
      assert.equal(resumo.temDescontoGeral, false);
      assert.equal(resumo.subtotalCents, 9000);
      assert.equal(resumo.totalCents, 9000, `${tabela}: desconto do item entra uma unica vez`);
    }
  });

  it("5. descontos em varios itens (percentual e dinheiro) com item sem desconto", async () => {
    for (const tabela of ["quotes", "reservations"] as Tabela[]) {
      const { fichas, resumo } = await inserirDocumento(tabela, {
        items: [
          { qty: 3, unit_price_cents: 2000, discount_cents: 300, discount_expr: "5%" },
          { qty: 2, unit_price_cents: 5000, discount_cents: 500, discount_expr: null },
          { qty: 1, unit_price_cents: 1000 },
        ],
      });
      assert.deepEqual(
        fichas.map((f) => [f.valorOriginalCents, f.descontoCents, f.valorFinalCents]),
        [
          [6000, 300, 5700],
          [10000, 500, 9500],
          [1000, 0, 1000],
        ],
      );
      assert.equal(fichas[0].descontoRotulo, `5% (${R(300)})`);
      assert.equal(fichas[1].descontoRotulo, R(500));
      assert.equal(fichas[2].descontoRotulo, "");
      assert.equal(resumo.subtotalCents, 5700 + 9500 + 1000);
      assert.equal(resumo.totalCents, 16200);
    }
  });

  it("6. desconto nos itens e desconto geral simultaneos, sem duplicar valor", async () => {
    for (const tabela of ["quotes", "reservations"] as Tabela[]) {
      const { doc, resumo } = await inserirDocumento(tabela, {
        header: { discount_cents: 1500, discount_expr: "10%" },
        items: [
          { qty: 4, unit_price_cents: 2500, discount_cents: 1000, discount_expr: null },
          { qty: 2, unit_price_cents: 3000 },
        ],
      });
      // itens: (10000 - 1000) + 6000 = 15000; desconto geral 10% = 1500; total 13500
      assert.equal(doc.items_cents, 15000);
      assert.equal(resumo.subtotalCents, 15000, "subtotal ja inclui o desconto do item uma vez");
      assert.equal(resumo.temDescontoItens, true);
      assert.equal(resumo.temDescontoGeral, true);
      assert.equal(resumo.descontoGeralCents, 1500);
      assert.equal(resumo.descontoGeralRotulo, `10% (${R(1500)})`);
      assert.equal(resumo.totalCents, 13500);
      assert.equal(resumo.subtotalCents - resumo.descontoGeralCents, resumo.totalCents);
    }
  });

  it("7. quantidades e periodos diferentes: original usa qty x period_qty x unit", async () => {
    for (const tabela of ["quotes", "reservations"] as Tabela[]) {
      const { fichas, resumo } = await inserirDocumento(tabela, {
        items: [
          {
            product_id: 3,
            qty: 3,
            unit_price_cents: 2000,
            pricing_mode: "diaria",
            period_qty: 4,
            discount_cents: 2400,
            discount_expr: "10%",
          },
          { qty: 5, unit_price_cents: 1000 },
        ],
      });
      assert.equal(fichas[0].valorOriginalCents, 24000, "3 x 4 diarias x R$ 20");
      assert.equal(fichas[0].descontoCents, 2400);
      assert.equal(fichas[0].valorFinalCents, 21600);
      assert.equal(fichas[0].descontoRotulo, `10% (${R(2400)})`);
      assert.equal(fichas[1].valorOriginalCents, 5000);
      assert.equal(resumo.subtotalCents, 26600);
      assert.equal(resumo.totalCents, 26600);
    }
  });

  it("8. kit e produto individual na mesma reserva", async () => {
    for (const tabela of ["quotes", "reservations"] as Tabela[]) {
      const { fichas, resumo } = await inserirDocumento(tabela, {
        items: [
          { product_id: 2, qty: 1, unit_price_cents: 15000, discount_cents: 1500, discount_expr: "10%" },
          { product_id: 1, qty: 4, unit_price_cents: 500 },
        ],
      });
      assert.equal(fichas[0].valorOriginalCents, 15000);
      assert.equal(fichas[0].valorFinalCents, 13500);
      assert.equal(fichas[1].valorOriginalCents, 2000);
      assert.equal(fichas[1].valorFinalCents, 2000);
      assert.equal(resumo.subtotalCents, 15500);
      assert.equal(resumo.totalCents, 15500);
    }
  });

  it("9. frete e outros servicos entram no subtotal antes do desconto geral", async () => {
    for (const tabela of ["quotes", "reservations"] as Tabela[]) {
      const { doc, resumo } = await inserirDocumento(tabela, {
        header: { freight_cents: 2500, other_cents: 500, discount_cents: 500, discount_expr: null },
        items: [{ qty: 1, unit_price_cents: 10000 }],
      });
      const linhas = linhasServicoDocumento(doc, { frete: "Frete", extensao: "Extensão" });
      assert.deepEqual(
        linhas.map((l) => [l.rotulo, l.valor]),
        [
          ["Frete", 2500],
          ["Outros serviços", 500],
        ],
      );
      assert.equal(resumo.subtotalCents, 13000, "10000 + frete 2500 + outros 500");
      assert.equal(resumo.descontoGeralCents, 500);
      assert.equal(resumo.totalCents, 12500);
    }
  });

  it("10. reserva antiga (sem discount_expr e com subtotal ja gravado) mantem os valores", async () => {
    const id = await insert(
      `INSERT INTO reservations
         (number, customer_id, status, event_date, delivery_at, pickup_at, company_id,
          items_cents, discount_cents, total_cents)
       VALUES ('LIMA-ANTIGA', 1, 'confirmada', '2026-09-10', '2026-09-10T08:00', '2026-09-11T10:00', 1,
              23500, 1000, 22500)`,
    );
    await insert(
      `INSERT INTO reservation_items
         (reservation_id, product_id, qty, unit_price_cents, discount_cents, subtotal_cents, company_id)
       VALUES (?, 1, 3, 8000, 500, 23500, 1)`,
      [id],
    );
    const antiga = await lerDocumento("reservations", id);
    assert.equal(antiga.itens[0].period_qty, 1, "default da migracao 0044");
    assert.equal(antiga.itens[0].discount_expr, null);
    assert.equal(antiga.fichas[0].valorOriginalCents, 24000);
    assert.equal(antiga.fichas[0].descontoCents, 500);
    assert.equal(antiga.fichas[0].valorFinalCents, 23500);
    assert.equal(antiga.fichas[0].descontoRotulo, R(500), "sem expressao, rotulo em dinheiro");
    assert.equal(antiga.resumo.subtotalCents, 23500);
    assert.equal(antiga.resumo.descontoGeralCents, 1000);
    assert.equal(antiga.resumo.descontoGeralRotulo, R(1000));
    assert.equal(antiga.resumo.totalCents, 22500);

    // recalc posterior reproduz bit a bit os valores antigos
    const { recalcReservation } = await import("../src/lib/reservations.ts");
    await recalcReservation(id);
    const depois = await lerDocumento("reservations", id);
    assert.equal(depois.resumo.subtotalCents, 23500);
    assert.equal(depois.resumo.totalCents, 22500);
    assert.equal(depois.fichas[0].valorOriginalCents, 24000);
  });

  it("desconto maior que o valor do item ou da reserva nunca gera negativo nem centavo solto", async () => {
    for (const tabela of ["quotes", "reservations"] as Tabela[]) {
      const { fichas, resumo } = await inserirDocumento(tabela, {
        header: { discount_cents: 99999, discount_expr: "50%" },
        items: [{ qty: 1, unit_price_cents: 1000, discount_cents: 5000, discount_expr: null }],
      });
      assert.equal(fichas[0].valorOriginalCents, 1000);
      assert.equal(fichas[0].descontoCents, 1000, "limitado ao proprio item");
      assert.equal(fichas[0].valorFinalCents, 0);
      assert.equal(resumo.subtotalCents, 0);
      assert.equal(resumo.temDescontoGeral, false, "sem base para desconto geral");
      assert.equal(resumo.totalCents, 0);
    }
  });
});
