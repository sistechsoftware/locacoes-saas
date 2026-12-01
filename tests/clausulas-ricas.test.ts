/**
 * Formatacao rica do texto das clausulas contratuais.
 *
 * O que estes testes travam:
 *   - clausula formatada e sanitizada na gravacao (mesmo sanitizador do
 *     contrato: sem script, sem evento, sem estilo perigoso);
 *   - modelo formatado preserva negrito/paragrafos da clausula;
 *   - clausula ANTIGA em texto puro continua escapada e com as quebras de
 *     sempre — nenhum contrato existente muda de aparencia;
 *   - modelo em texto puro recebe a clausula achatada (sem tags), legivel;
 *   - o snapshot guarda o conteudo aplicado e o contrato ja gerado nao muda
 *     quando a clausula e editada depois.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createTestDb } from "./helpers/d1.ts";
import { insert, one } from "../src/lib/db.ts";
import { setSettings } from "../src/lib/settings.ts";
import {
  clausulasContratuais,
  conteudoClausulaHtml,
  salvarClausula,
} from "../src/lib/contract-clauses.ts";
import { buildContractBody, ensureContract } from "../src/lib/contracts.ts";
import { recalcReservation } from "../src/lib/reservations.ts";
import { htmlParaTextoSimples } from "../src/lib/contract-html.ts";

let seq = 0;
let cliente = 0;
let mesa = 0;

async function reservaComMesa(): Promise<number> {
  const id = await insert(
    `INSERT INTO reservations (number, customer_id, status, event_date) VALUES (?,?,'confirmada','2026-10-10')`,
    [`RICA-${String(++seq).padStart(3, "0")}`, cliente],
  );
  const itemId = await insert(
    `INSERT INTO reservation_items (reservation_id, product_id, qty, unit_price_cents) VALUES (?,?,1,0)`,
    [id, mesa],
  );
  await insert(
    `INSERT INTO reservation_item_components (reservation_id, reservation_item_id, product_id, qty_per_unit, qty)
     VALUES (?,?,?,1,1)`,
    [id, itemId, mesa],
  );
  await recalcReservation(id);
  return id;
}

async function clausula(title: string, content: string): Promise<number> {
  const r = await salvarClausula(
    { title, content, kind: "geral", sort_order: 1, active: 1, categoriaIds: [] },
    1,
  );
  assert.ok(r.ok, r.ok ? "" : r.erro);
  return r.id;
}

beforeEach(async () => {
  createTestDb();
  seq = 0;
  cliente = await insert(`INSERT INTO customers (name) VALUES ('Cliente Teste')`);
  mesa = await insert(
    `INSERT INTO products (code, name, kind, total_qty, rent_price_cents, replace_cents)
     VALUES ('P-001','Mesa','simples',0,0,8000)`,
  );
  await setSettings({
    contract_template: "CONTRATO {{cliente}} - {{itens}}",
    contract_template_digital: "DIGITAL {{itens}}",
  });
});

describe("formatacao rica nas clausulas", () => {
  it("grava a clausula formatada ja sanitizada", async () => {
    await clausula(
      "Conservação",
      '<p style="text-align: justify"><b>Não</b> molhe</p><script>alert(1)</script><i onclick="alert(1)">x</i>',
    );
    const c = (await clausulasContratuais(1))[0];
    assert.ok(c.content.includes('<p style="text-align: justify">'), c.content);
    assert.ok(c.content.includes("<b>Não</b>"), c.content);
    assert.ok(c.content.includes("<i>x</i>"), c.content);
    assert.ok(!c.content.toLowerCase().includes("script"), c.content);
    assert.ok(!c.content.includes("onclick"), c.content);
  });

  it("modelo formatado preserva a formatacao e os paragrafos da clausula", async () => {
    await clausula("Conservação", "<p><b>Não molhe</b> o forro.</p>");
    await setSettings({
      contract_template: "<p>{{itens}}</p>",
      contract_template_digital: "<p>{{itens}}</p>",
    });
    const corpo = await buildContractBody(await reservaComMesa(), "CTR-1");
    assert.ok(corpo.includes("<b>1. CONSERVAÇÃO</b>"), corpo);
    assert.ok(corpo.includes("<p><b>Não molhe</b> o forro.</p>"), corpo);
    // nada de tag do usuario escapada quando o conteudo e formatado
    assert.ok(!corpo.includes("&lt;b&gt;"), corpo);
  });

  it("clausula antiga em texto puro continua escapada e com quebras", async () => {
    await clausula("Antiga", "Use <b> com cuidado\nsegunda linha");
    await setSettings({
      contract_template: "<p>{{itens}}</p>",
      contract_template_digital: "<p>{{itens}}</p>",
    });
    const corpo = await buildContractBody(await reservaComMesa(), "CTR-2");
    assert.ok(corpo.includes("&lt;b&gt; com cuidado"), corpo);
    assert.ok(corpo.includes("<br>segunda linha"), corpo);
  });

  it("modelo em texto puro recebe a clausula achatada, sem tags", async () => {
    await clausula("Formatada", "<p><b>Não</b> molhe</p><ul><li>Item</li></ul>");
    const corpo = await buildContractBody(await reservaComMesa(), "CTR-3");
    assert.ok(corpo.includes("Não molhe"), corpo);
    assert.ok(corpo.includes("- Item"), corpo);
    assert.ok(!corpo.includes("<b>"), corpo);
    assert.ok(!corpo.includes("<li>"), corpo);
    assert.ok(!corpo.includes("<p>"), corpo);
  });

  it("snapshot guarda o conteudo aplicado e o contrato gerado nao muda", async () => {
    const id = await clausula("Conservação", "<p><b>Não</b> molhe</p>");
    const reservaId = await reservaComMesa();
    const contratoId = await ensureContract(reservaId);
    const antes = (await one<any>(
      `SELECT body, clauses_snapshot FROM contracts WHERE id = ?`,
      [contratoId],
    ))!;
    assert.equal(JSON.parse(antes.clauses_snapshot)[0].conteudo, "<p><b>Não</b> molhe</p>");

    await salvarClausula(
      { id, title: "Conservação", content: "<p>Outro texto</p>", kind: "geral", active: 1, sort_order: 1, categoriaIds: [] },
      1,
    );

    const depois = (await one<any>(
      `SELECT body, clauses_snapshot FROM contracts WHERE id = ?`,
      [contratoId],
    ))!;
    assert.equal(depois.body, antes.body);
    assert.equal(depois.clauses_snapshot, antes.clauses_snapshot);
  });
});

describe("conteudo da clausula em HTML", () => {
  it("clausula formatada passa pelo sanitizador de novo", () => {
    assert.equal(
      conteudoClausulaHtml({ content: "<b>x</b><script>alert(1)</script>" }),
      "<p><b>x</b></p>",
    );
  });

  it("texto puro e escapado, com as quebras preservadas", () => {
    assert.equal(conteudoClausulaHtml({ content: "a < b\nc" }), "<p>a &lt; b<br>c</p>");
  });
});

describe("htmlParaTextoSimples", () => {
  it("texto puro volta exatamente igual", () => {
    assert.equal(htmlParaTextoSimples("a < b &amp; c"), "a < b &amp; c");
  });

  it("converte quebras, itens de lista e entidades", () => {
    assert.equal(
      htmlParaTextoSimples("<p>um<br>dois</p><ul><li>três &amp; quatro</li></ul>"),
      "um\ndois\n- três & quatro",
    );
  });
});
