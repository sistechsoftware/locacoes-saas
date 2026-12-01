/**
 * Contrato inteligente + gerenciador dinamico de clausulas.
 *
 * O que estes testes travam:
 *   - clausula geral entra sempre; condicional so com a categoria presente;
 *   - clausula ligada a varias categorias aparece UMA vez;
 *   - categoria/produto/clausula sao cadastro da empresa: criar uma categoria
 *     nova e uma clausula nova funciona sem tocar no codigo;
 *   - kits sao abertos nos componentes com a quantidade total (10 kits = 10
 *     mesas + 40 cadeiras), respeitando receitas diferentes;
 *   - valores de reposicao so dos equipamentos da reserva; sem cadastro nao ha
 *     valor inventado nem tabela vazia;
 *   - ordem definida pelo usuario, sem titulo repetido;
 *   - contrato ja gerado nao muda quando clausula/produto/valor mudam depois;
 *   - modelos antigos continuam validos (blocos entram antes do fecho) e quem
 *     usa {{clausulas}}/{{valores_reposicao}} escolhe onde eles aparecem;
 *   - isolamento entre empresas.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createTestDb } from "./helpers/d1.ts";
import { all, insert, one, run } from "../src/lib/db.ts";
import { setSettings } from "../src/lib/settings.ts";
import {
  alternarClausula,
  categoriasContratuais,
  clausulasAplicaveis,
  clausulasContratuais,
  clausulasTexto,
  criarCategoriaContratual,
  definirCategoriasDoProduto,
  editarCategoriaContratual,
  equipamentosDaReserva,
  excluirCategoriaContratual,
  excluirClausula,
  inserirAntesDoFecho,
  moverClausula,
  salvarClausula,
  valoresReposicaoTexto,
} from "../src/lib/contract-clauses.ts";
import { buildContractBody, ensureContract } from "../src/lib/contracts.ts";
import { recalcReservation } from "../src/lib/reservations.ts";

let seq = 0;
let cliente = 0;

async function produto(
  nome: string,
  opts: { kind?: "simples" | "kit"; replace?: number } = {},
): Promise<number> {
  return await insert(
    `INSERT INTO products (code, name, kind, total_qty, rent_price_cents, replace_cents) VALUES (?,?,?,0,0,?)`,
    [`P-${String(++seq).padStart(3, "0")}`, nome, opts.kind ?? "simples", opts.replace ?? 0],
  );
}

async function compor(kitId: number, partes: { product_id: number; quantity: number }[]) {
  for (const p of partes) {
    await insert(
      `INSERT INTO product_components (parent_product_id, component_product_id, quantity) VALUES (?,?,?)`,
      [kitId, p.product_id, p.quantity],
    );
  }
}

type ItemReserva = {
  product_id: number;
  qty: number;
  componentes?: { product_id: number; qty_per_unit: number }[];
};

/** Reserva com o retrato da composicao gravado, como o writeRental faz. */
async function reserva(itens: ItemReserva[]): Promise<number> {
  const id = await insert(
    `INSERT INTO reservations (number, customer_id, status, event_date) VALUES (?,?,'confirmada','2026-10-10')`,
    [`LIMA-${String(++seq).padStart(3, "0")}`, cliente],
  );
  for (const item of itens) {
    const itemId = await insert(
      `INSERT INTO reservation_items (reservation_id, product_id, qty, unit_price_cents) VALUES (?,?,?,0)`,
      [id, item.product_id, item.qty],
    );
    const componentes =
      item.componentes ?? [{ product_id: item.product_id, qty_per_unit: 1 }];
    for (const c of componentes) {
      await insert(
        `INSERT INTO reservation_item_components (reservation_id, reservation_item_id, product_id, qty_per_unit, qty)
         VALUES (?,?,?,?,?)`,
        [id, itemId, c.product_id, c.qty_per_unit, c.qty_per_unit * item.qty],
      );
    }
  }
  await recalcReservation(id);
  return id;
}

async function categoria(nome: string, companyId = 1): Promise<number> {
  const r = await criarCategoriaContratual(nome, companyId);
  assert.ok(r.ok, r.ok ? "" : r.erro);
  return r.id;
}

async function clausula(dados: {
  title: string;
  content?: string;
  kind?: "geral" | "condicional";
  sort_order?: number;
  ativa?: boolean;
  categorias?: number[];
}): Promise<number> {
  const r = await salvarClausula(
    {
      title: dados.title,
      content: dados.content ?? `Texto de ${dados.title}.`,
      kind: dados.kind ?? "geral",
      sort_order: dados.sort_order ?? 0,
      active: dados.ativa === false ? 0 : 1,
      categoriaIds: dados.categorias ?? [],
    },
    1,
  );
  assert.ok(r.ok, r.ok ? "" : r.erro);
  return r.id;
}

async function classificar(produtoId: number, categorias: number[]) {
  const r = await definirCategoriasDoProduto(produtoId, categorias, 1);
  assert.ok(r.ok, r.ok ? "" : r.erro);
}

/** Cenario base: mesa, cadeira, forro, pula-pula e um kit 1 mesa + 4 cadeiras. */
async function cenario() {
  const mesa = await produto("Mesa", { replace: 8000 });
  const cadeira = await produto("Cadeira", { replace: 4000 });
  const forro = await produto("Forro de mesa", { replace: 5000 });
  const pula = await produto("Pula-pula", { replace: 50000 });
  const kit = await produto("Kit Festa", { kind: "kit" });
  await compor(kit, [
    { product_id: mesa, quantity: 1 },
    { product_id: cadeira, quantity: 4 },
  ]);

  const catMesa = await categoria("Mesa");
  const catCadeira = await categoria("Cadeira");
  const catForro = await categoria("Forro");
  const catPula = await categoria("Pula-pula");
  await classificar(mesa, [catMesa]);
  await classificar(cadeira, [catCadeira]);
  await classificar(forro, [catForro]);
  await classificar(pula, [catPula]);

  const geral = await clausula({ title: "Responsabilidade geral", kind: "geral", sort_order: 1 });
  const cMesa = await clausula({
    title: "Conservação de mesas",
    kind: "condicional",
    categorias: [catMesa],
    sort_order: 2,
  });
  const cCadeira = await clausula({
    title: "Conservação de cadeiras",
    kind: "condicional",
    categorias: [catCadeira],
    sort_order: 3,
  });
  const cForro = await clausula({
    title: "Cuidados com forros",
    kind: "condicional",
    categorias: [catForro],
    sort_order: 4,
  });
  const cPula = await clausula({
    title: "Utilização do pula-pula",
    kind: "condicional",
    categorias: [catPula],
    sort_order: 5,
  });

  return { mesa, cadeira, forro, pula, kit, catMesa, catCadeira, catForro, catPula, geral, cMesa, cCadeira, cForro, cPula };
}

function titulos(selecao: { clausulas: { title: string }[] }) {
  return selecao.clausulas.map((c) => c.title);
}

beforeEach(async () => {
  createTestDb();
  seq = 0;
  cliente = await insert(`INSERT INTO customers (name) VALUES ('Cliente Teste')`);
  await setSettings({ contract_template: "CONTRATO {{cliente}} - {{itens}}", contract_template_digital: "DIGITAL {{itens}}" });
});

describe("selecao de clausulas por categoria contratual", () => {
  it("reserva so com mesas: geral + mesa, sem cadeira/forro/pula-pula", async () => {
    const c = await cenario();
    const r = await reserva([{ product_id: c.mesa, qty: 2 }]);
    const sel = await clausulasAplicaveis(r, 1);
    assert.deepEqual(titulos(sel), ["Responsabilidade geral", "Conservação de mesas"]);
  });

  it("reserva so com cadeiras", async () => {
    const c = await cenario();
    const r = await reserva([{ product_id: c.cadeira, qty: 10 }]);
    assert.deepEqual(titulos(await clausulasAplicaveis(r, 1)), [
      "Responsabilidade geral",
      "Conservação de cadeiras",
    ]);
  });

  it("kit de mesa e cadeira ativa as duas clausulas", async () => {
    const c = await cenario();
    const r = await reserva([
      { product_id: c.kit, qty: 10, componentes: [
        { product_id: c.mesa, qty_per_unit: 1 },
        { product_id: c.cadeira, qty_per_unit: 4 },
      ] },
    ]);
    assert.deepEqual(titulos(await clausulasAplicaveis(r, 1)), [
      "Responsabilidade geral",
      "Conservação de mesas",
      "Conservação de cadeiras",
    ]);
  });

  it("kit + forro inclui cuidados com forros", async () => {
    const c = await cenario();
    const r = await reserva([
      { product_id: c.kit, qty: 2, componentes: [
        { product_id: c.mesa, qty_per_unit: 1 },
        { product_id: c.cadeira, qty_per_unit: 4 },
      ] },
      { product_id: c.forro, qty: 2 },
    ]);
    assert.deepEqual(titulos(await clausulasAplicaveis(r, 1)), [
      "Responsabilidade geral",
      "Conservação de mesas",
      "Conservação de cadeiras",
      "Cuidados com forros",
    ]);
  });

  it("pula-pula entra apenas quando ha pula-pula", async () => {
    const c = await cenario();
    const r = await reserva([{ product_id: c.pula, qty: 1 }]);
    const sel = await clausulasAplicaveis(r, 1);
    assert.deepEqual(titulos(sel), ["Responsabilidade geral", "Utilização do pula-pula"]);
  });

  it("clausula ligada a mesa e cadeira aparece UMA vez", async () => {
    const c = await cenario();
    const unica = await clausula({
      title: "Conservação de mesas e cadeiras",
      kind: "condicional",
      categorias: [c.catMesa, c.catCadeira],
      sort_order: 10,
    });
    const r = await reserva([
      { product_id: c.mesa, qty: 1 },
      { product_id: c.cadeira, qty: 4 },
    ]);
    const sel = await clausulasAplicaveis(r, 1);
    assert.equal(sel.clausulas.filter((x) => x.id === unica).length, 1);
    assert.deepEqual(titulos(sel), [
      "Responsabilidade geral",
      "Conservação de mesas",
      "Conservação de cadeiras",
      "Conservação de mesas e cadeiras",
    ]);
  });

  it("clausula desativada nao entra; reativar volta a incluir", async () => {
    const c = await cenario();
    const r = await reserva([{ product_id: c.mesa, qty: 1 }]);
    await alternarClausula(c.cMesa, false, 1);
    assert.deepEqual(titulos(await clausulasAplicaveis(r, 1)), ["Responsabilidade geral"]);
    await alternarClausula(c.cMesa, true, 1);
    assert.deepEqual(titulos(await clausulasAplicaveis(r, 1)), [
      "Responsabilidade geral",
      "Conservação de mesas",
    ]);
  });

  it("clausula excluida deixa de ser aplicada aos proximos contratos", async () => {
    const c = await cenario();
    const r = await reserva([{ product_id: c.mesa, qty: 1 }]);
    await excluirClausula(c.cMesa, 1);
    assert.deepEqual(titulos(await clausulasAplicaveis(r, 1)), ["Responsabilidade geral"]);
  });
});

describe("categorias, ordem e cadastro dinamico", () => {
  it("ordem definida pelo usuario e respeitada, e mover troca posicoes", async () => {
    await clausula({ title: "Segunda", sort_order: 5 });
    await clausula({ title: "Primeira", sort_order: 1 });
    const lista = await clausulasContratuais(1);
    assert.deepEqual(lista.map((c) => c.title), ["Primeira", "Segunda"]);
    await moverClausula(lista[1].id, "cima", 1);
    const depois = await clausulasContratuais(1);
    assert.deepEqual(depois.map((c) => c.title), ["Segunda", "Primeira"]);
  });

  it("edita titulo, conteudo e tipo da clausula", async () => {
    const id = await clausula({ title: "Antiga", content: "Texto antigo", kind: "geral" });
    const cat = await categoria("Tenda");
    const r = await salvarClausula(
      { id, title: "Nova", content: "Texto novo", kind: "condicional", categoriaIds: [cat] },
      1,
    );
    assert.ok(r.ok, r.ok ? "" : r.erro);
    const c = (await clausulasContratuais(1)).find((x) => x.id === id)!;
    assert.equal(c.title, "Nova");
    assert.equal(c.content, "Texto novo");
    assert.equal(c.kind, "condicional");
    assert.deepEqual(c.categoriaIds, [cat]);
  });

  it("categoria nova + clausula nova funcionam sem alterar o codigo", async () => {
    const mesa = await produto("Mesa");
    const tenda = await produto("Tenda 3x3");
    const cat = await categoria("Tenda");
    await classificar(tenda, [cat]);
    const id = await clausula({ title: "Regras da tenda", kind: "condicional", categorias: [cat] });
    const r = await reserva([{ product_id: tenda, qty: 1 }]);
    const sel = await clausulasAplicaveis(r, 1);
    assert.deepEqual(titulos(sel), ["Regras da tenda"]);
    assert.equal(sel.clausulas[0].id, id);
    // reserva sem a categoria nao recebe a clausula
    const soMesa = await reserva([{ product_id: mesa, qty: 1 }]);
    assert.deepEqual(titulos(await clausulasAplicaveis(soMesa, 1)), []);
  });

  it("clausula condicional sem categoria e recusada", async () => {
    const r = await salvarClausula(
      { title: "Sem categoria", content: "Texto", kind: "condicional", categoriaIds: [] },
      1,
    );
    assert.equal(r.ok, false);
  });

  it("nao exclui categoria com produto ou clausula vinculados", async () => {
    const mesa = await produto("Mesa");
    const cat = await categoria("Mesa");
    await classificar(mesa, [cat]);
    const bloqueada = await excluirCategoriaContratual(cat, 1);
    assert.equal(bloqueada.ok, false);
    await classificar(mesa, []);
    const ok = await excluirCategoriaContratual(cat, 1);
    assert.equal(ok.ok, true);
  });

  it("categoria pode ser renomeada e duplicada e recusada", async () => {
    const cat = await categoria("Mesa");
    const edit = await editarCategoriaContratual(cat, "Mesas grandes", 1);
    assert.ok(edit.ok);
    const dup = await criarCategoriaContratual("mesas grandes", 1);
    assert.equal(dup.ok, false);
    const lista = await categoriasContratuais(1);
    assert.equal(lista.length, 1);
    assert.equal(lista[0].name, "Mesas grandes");
  });

  it("isolamento entre empresas: clausulas e categorias nao vazam", async () => {
    await run(`INSERT INTO companies (id, name, active) VALUES (2, 'Outra Empresa', 1)`);
    const cat2 = await categoria("Mesa", 2);
    const r2 = await salvarClausula(
      { title: "Clausula da outra empresa", content: "Texto", kind: "condicional", categoriaIds: [cat2] },
      2,
    );
    assert.ok(r2.ok);
    assert.deepEqual(await clausulasContratuais(1), []);
    assert.deepEqual((await categoriasContratuais(1)).map((c) => c.name), []);

    // categoria de outra empresa nao pode ser usada na empresa 1
    const cruzada = await salvarClausula(
      { title: "Tentativa", content: "Texto", kind: "condicional", categoriaIds: [cat2] },
      1,
    );
    assert.equal(cruzada.ok, false);
  });

  it("mesmo produto pode ter varias categorias contratuais", async () => {
    const kit = await produto("Kit Mesa + Cadeiras", { kind: "kit" });
    const catMesa = await categoria("Mesa");
    const catCadeira = await categoria("Cadeira");
    await classificar(kit, [catMesa, catCadeira]);
    const equipamentos = await equipamentosDaReserva(
      await reserva([{ product_id: kit, qty: 1 }]),
      1,
    );
    assert.deepEqual(equipamentos[0].categorias.sort(), ["Cadeira", "Mesa"]);
  });
});

describe("equipamentos, kits e valores de reposicao", () => {
  it("10 kits 1 mesa + 4 cadeiras = 10 mesas e 40 cadeiras", async () => {
    const c = await cenario();
    const r = await reserva([
      { product_id: c.kit, qty: 10, componentes: [
        { product_id: c.mesa, qty_per_unit: 1 },
        { product_id: c.cadeira, qty_per_unit: 4 },
      ] },
    ]);
    const eq = await equipamentosDaReserva(r, 1);
    const porNome = new Map(eq.map((e) => [e.name, e.qty]));
    assert.equal(porNome.get("Mesa"), 10);
    assert.equal(porNome.get("Cadeira"), 40);
    assert.equal(eq.length, 2);
  });

  it("kits com composicoes diferentes somam corretamente", async () => {
    const mesa = await produto("Mesa", { replace: 8000 });
    const cadeira = await produto("Cadeira", { replace: 4000 });
    const kitA = await produto("Kit A", { kind: "kit" });
    const kitB = await produto("Kit B", { kind: "kit" });
    await compor(kitA, [{ product_id: mesa, quantity: 1 }]);
    await compor(kitB, [
      { product_id: mesa, quantity: 2 },
      { product_id: cadeira, quantity: 8 },
    ]);
    const r = await reserva([
      { product_id: kitA, qty: 3, componentes: [{ product_id: mesa, qty_per_unit: 1 }] },
      { product_id: kitB, qty: 2, componentes: [
        { product_id: mesa, qty_per_unit: 2 },
        { product_id: cadeira, qty_per_unit: 8 },
      ] },
    ]);
    // kitA ainda nao tem cadeiras na reserva: 2x8 = 16
    const eq = await equipamentosDaReserva(r, 1);
    const porNome = new Map(eq.map((e) => [e.name, e.qty]));
    assert.equal(porNome.get("Mesa"), 3 + 4);
    assert.equal(porNome.get("Cadeira"), 16);
  });

  it("valores de reposicao listam somente os equipamentos da reserva", async () => {
    const c = await cenario();
    const r = await reserva([
      { product_id: c.mesa, qty: 10 },
      { product_id: c.cadeira, qty: 40 },
    ]);
    const eq = await equipamentosDaReserva(r, 1);
    const texto = valoresReposicaoTexto(eq);
    assert.ok(texto.includes("10 x Mesa"));
    assert.ok(texto.includes("40 x Cadeira"));
    assert.ok(!texto.includes("Pula-pula"));
    assert.ok(!texto.includes("Forro"));
  });

  it("produto sem valor de reposicao nao vira valor inventado", async () => {
    const semValor = await produto("Mesa sem valor");
    const comValor = await produto("Cadeira", { replace: 4000 });
    const r = await reserva([
      { product_id: semValor, qty: 2 },
      { product_id: comValor, qty: 1 },
    ]);
    const texto = valoresReposicaoTexto(await equipamentosDaReserva(r, 1));
    assert.ok(texto.includes("Mesa sem valor — valor de reposição não configurado"));
    assert.ok(texto.includes("1 x Cadeira — R$"));
  });

  it("empresa sem reposicao configurada nao ganha tabela vazia", async () => {
    const mesa = await produto("Mesa");
    const r = await reserva([{ product_id: mesa, qty: 1 }]);
    assert.equal(valoresReposicaoTexto(await equipamentosDaReserva(r, 1)), "");
  });
});

describe("contrato gerado", () => {
  it("aplica clausulas e reposicoes do cenario e preserva o modelo", async () => {
    const c = await cenario();
    const r = await reserva([
      { product_id: c.mesa, qty: 2 },
      { product_id: c.cadeira, qty: 4 },
    ]);
    const corpo = await buildContractBody(r, "CTR-001");
    assert.ok(corpo.startsWith("CONTRATO Cliente Teste - "));
    assert.ok(corpo.includes("1. RESPONSABILIDADE GERAL"));
    assert.ok(corpo.includes("2. CONSERVAÇÃO DE MESAS"));
    assert.ok(corpo.includes("3. CONSERVAÇÃO DE CADEIRAS"));
    assert.ok(!corpo.includes("PULA-PULA"));
    assert.ok(corpo.includes("VALORES DE REPOSIÇÃO"));
    assert.ok(corpo.includes("2 x Mesa"));
    assert.ok(corpo.includes("4 x Cadeira"));
    assert.ok(!corpo.includes("Pula-pula"));
  });

  it("modelo com variaveis novas decide onde os blocos aparecem", async () => {
    const mesa = await produto("Mesa", { replace: 8000 });
    const cat = await categoria("Mesa");
    await classificar(mesa, [cat]);
    await clausula({ title: "Regra da mesa", kind: "condicional", categorias: [cat] });
    await setSettings({
      contract_template: "INICIO\n{{clausulas}}\nVALORES\n{{valores_reposicao}}\nFIM",
      contract_template_digital: "INICIO\n{{clausulas}}\nFIM",
    });
    const r = await reserva([{ product_id: mesa, qty: 1 }]);
    const corpo = await buildContractBody(r, "CTR-001");
    assert.equal((corpo.match(/REGRA DA MESA/g) ?? []).length, 1);
    assert.equal((corpo.match(/VALORES DE REPOSIÇÃO/g) ?? []).length, 1);
    assert.ok(corpo.indexOf("INICIO") < corpo.indexOf("REGRA DA MESA"));
    assert.ok(corpo.indexOf("REGRA DA MESA") < corpo.indexOf("FIM"));
  });

  it("blocos entram antes do fecho de assinatura no modelo antigo", async () => {
    const mesa = await produto("Mesa", { replace: 8000 });
    await setSettings({
      contract_template: "CONTRATO\n\nUberlândia, 10 de outubro de 2026.\n\n____________________\n{{empresa}}",
      contract_template_digital: "CONTRATO\n\nUberlândia, 10 de outubro de 2026.\n\n____________________",
    });
    const r = await reserva([{ product_id: mesa, qty: 1 }]);
    const corpo = await buildContractBody(r, "CTR-001");
    assert.ok(corpo.indexOf("VALORES DE REPOSIÇÃO") < corpo.indexOf("Uberlândia, 10 de outubro"));
    assert.ok(corpo.indexOf("____________________") > corpo.indexOf("VALORES DE REPOSIÇÃO"));
  });

  it("modelo HTML recebe clausulas escapadas", async () => {
    const mesa = await produto("Mesa", { replace: 8000 });
    const cat = await categoria("Mesa");
    await classificar(mesa, [cat]);
    await clausula({
      title: "Regra <b>especial</b>",
      content: "Nao use <script>alert(1)</script> no equipamento.",
      kind: "condicional",
      categorias: [cat],
    });
    await setSettings({
      contract_template: "<p>{{itens}}</p>",
      contract_template_digital: "<p>{{itens}}</p>",
    });
    const r = await reserva([{ product_id: mesa, qty: 1 }]);
    const corpo = await buildContractBody(r, "CTR-001");
    // titulo sai em maiusculas, mas o marcador do usuario e escapado
    assert.ok(/&lt;B&gt;ESPECIAL&lt;\/B&gt;/.test(corpo), corpo);
    assert.ok(!corpo.includes("<script>"));
  });

  it("contrato gerado nao muda quando clausula e valor de reposicao mudam depois", async () => {
    const c = await cenario();
    const r = await reserva([{ product_id: c.mesa, qty: 2 }]);
    const id = await ensureContract(r);
    const antes = (await one<any>(`SELECT body, clauses_snapshot, replacements_snapshot FROM contracts WHERE id = ?`, [id]))!;
    assert.ok(antes.body.includes("CONSERVAÇÃO DE MESAS"));
    assert.ok(JSON.parse(antes.clauses_snapshot).length >= 2);
    assert.equal(JSON.parse(antes.replacements_snapshot)[0].valor_reposicao_cents, 8000);

    // muda o texto da clausula, o valor de reposicao e a composicao do kit
    await salvarClausula({ id: c.cMesa, title: "Novo titulo", content: "Novo texto", kind: "condicional", categoriaIds: [c.catMesa] }, 1);
    await run(`UPDATE products SET replace_cents = 99999 WHERE id = ?`, [c.mesa]);

    const depois = (await one<any>(`SELECT body, clauses_snapshot, replacements_snapshot FROM contracts WHERE id = ?`, [id]))!;
    assert.equal(depois.body, antes.body);
    assert.equal(depois.clauses_snapshot, antes.clauses_snapshot);
    assert.equal(depois.replacements_snapshot, antes.replacements_snapshot);
  });

  it("clausula geral ativa entra em contrato de qualquer reserva", async () => {
    await clausula({ title: "Cancelamento", content: "Regras de cancelamento.", kind: "geral" });
    const mesa = await produto("Mesa");
    const r = await reserva([{ product_id: mesa, qty: 1 }]);
    const corpo = await buildContractBody(r, "CTR-002");
    assert.ok(corpo.includes("1. CANCELAMENTO"));
  });

  it("clausulasTexto numera e separa titulo e conteudo", async () => {
    const texto = clausulasTexto([
      { id: 1, title: "Primeira", content: "A", kind: "geral", sort_order: 1 },
      { id: 2, title: "Segunda", content: "B", kind: "geral", sort_order: 2 },
    ]);
    assert.equal(texto, "1. PRIMEIRA\nA\n\n2. SEGUNDA\nB");
  });

  it("inserirAntesDoFecho sem fecho reconhecivel acrescenta no fim", () => {
    const saida = inserirAntesDoFecho("texto sem assinatura", "BLOCO", false);
    assert.ok(saida.startsWith("texto sem assinatura"));
    assert.ok(saida.includes("BLOCO"));
  });

  it("nao duplica titulo repetido", async () => {
    const mesa = await produto("Mesa");
    await clausula({ title: "Responsabilidade", content: "Texto A", kind: "geral", sort_order: 1 });
    await clausula({ title: "responsabilidade", content: "Texto B", kind: "geral", sort_order: 2 });
    const r = await reserva([{ product_id: mesa, qty: 1 }]);
    const sel = await clausulasAplicaveis(r, 1);
    assert.equal(sel.clausulas.length, 1);
  });
});
