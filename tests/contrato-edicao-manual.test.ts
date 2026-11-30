/**
 * Edicao manual do contrato x regeneracao x link publico.
 *
 * Regra coberta aqui:
 *   - o texto salvo a mao e a VERSAO VIGENTE do contrato (tela, impressao e
 *     link publico leem contracts.body);
 *   - a regeneracao atualiza as informacoes dinamicas da reserva quando o
 *     contrato ainda esta no texto do modelo, e PRESERVA o texto editado
 *     quando ele foi personalizado — nunca sobrescreve em silencio;
 *   - a primeira abertura do link publico nao reescreve por cima do texto
 *     personalizado (antes ela re-renderizava o modelo digital em cima dele);
 *   - contratos antigos, sem as colunas novas, seguem o comportamento de
 *     sempre.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createTestDb } from "./helpers/d1.ts";
import { insert, one, run } from "../src/lib/db.ts";
import { setSettings } from "../src/lib/settings.ts";
import {
  contratoTemEdicaoManual,
  ensureContract,
  regenerarCorpoContrato,
  salvarCorpoManual,
} from "../src/lib/contracts.ts";
import { congelarCorpoAoAbrir } from "../src/lib/assinatura-db.ts";
import { recalcReservation } from "../src/lib/reservations.ts";
import { money } from "../src/lib/format.ts";

const MODELO = "CONTRATO {{contrato}} - {{cliente}} - TOTAL {{valor_total}}";
const MODELO_DIGITAL = "MODELO DIGITAL - {{contrato}} - {{data_assinatura_digital}}";

let seq = 0;
let cliente = 0;
let produto = 0;

async function reserva(totalCents = 19000): Promise<number> {
  seq++;
  const id = await insert(
    `INSERT INTO reservations (number, customer_id, status, event_date, freight_cents)
     VALUES (?,?,'confirmada','2026-10-10',0)`,
    [`LIMA-${String(seq).padStart(3, "0")}`, cliente],
  );
  await insert(
    `INSERT INTO reservation_items (reservation_id, product_id, qty, unit_price_cents) VALUES (?,?,?,?)`,
    [id, produto, 1, totalCents],
  );
  await recalcReservation(id);
  return id;
}

async function contrato(id: number) {
  const row = await one<any>(`SELECT * FROM contracts WHERE id = ?`, [id]);
  assert.ok(row, "contrato existe");
  return row;
}

beforeEach(async () => {
  createTestDb();
  seq = 0;
  await insert(`INSERT INTO users (id, name, username, password_hash, role) VALUES (1,'Op','op','x','admin')`);
  cliente = await insert(`INSERT INTO customers (name, phone) VALUES ('Joao da Silva','11999990000')`);
  produto = await insert(`INSERT INTO products (code, name) VALUES ('P-1','Mesa')`);
  await setSettings({ contract_template: MODELO, contract_template_digital: MODELO_DIGITAL });
});

describe("criacao do contrato", () => {
  it("nasce com o texto do modelo e a referencia do texto gerado", async () => {
    const r = await reserva();
    const id = await ensureContract(r, 1);
    const c = await contrato(id);
    assert.ok(c.body.includes("Joao da Silva"), "texto montado a partir da reserva");
    assert.equal(c.body_generated, c.body, "body_generated guarda o texto do modelo");
    assert.equal(c.body_manual_at, null, "ninguem editou ainda");
    assert.equal(contratoTemEdicaoManual(c), false);
  });
});

describe("edicao manual", () => {
  it("salva no contrato correto e marca a edicao", async () => {
    const r = await reserva();
    const id = await ensureContract(r, 1);
    const texto = "TEXTO PERSONALIZADO PELO OPERADOR\nClausula extra a mao.";
    await salvarCorpoManual(id, 1, texto);

    const c = await contrato(id);
    assert.equal(c.body, texto, "o texto editado esta persistido no banco");
    assert.ok(c.body_manual_at, "a edicao manual fica marcada");
    assert.notEqual(c.body_generated, c.body, "o texto do modelo continua guardado separado");
    assert.equal(contratoTemEdicaoManual(c), true);

    // reabrir a tela = nova leitura do banco: a versao vigente e a editada
    const reaberto = await contrato(id);
    assert.equal(reaberto.body, texto);
  });

  it("nao afeta outro contrato da mesma reserva", async () => {
    const r = await reserva();
    const primeiro = await ensureContract(r, 1);
    const segundo = await insert(
      `INSERT INTO contracts (number, reservation_id, status, body, body_generated, company_id) VALUES ('CTR-X',?,'pendente','OUTRO','OUTRO',1)`,
      [r],
    );
    await salvarCorpoManual(primeiro, 1, "SO O PRIMEIRO MUDOU");
    const outro = await contrato(segundo);
    assert.equal(outro.body, "OUTRO");
    assert.equal(outro.body_manual_at, null);
  });
});

describe("regeneracao do contrato", () => {
  it("preserva o texto personalizado e atualiza so o texto do modelo", async () => {
    const r = await reserva(19000);
    const id = await ensureContract(r, 1);
    await salvarCorpoManual(id, 1, "TEXTO PERSONALIZADO - NAO PODE SUMIR");

    const resultado = await regenerarCorpoContrato(await contrato(id), false, 1);
    assert.deepEqual(resultado, { atualizado: false, manual: true });

    const c = await contrato(id);
    assert.equal(c.body, "TEXTO PERSONALIZADO - NAO PODE SUMIR", "edicao manual intacta");
    assert.ok(c.body_generated?.includes("CONTRATO"), "body_generated foi atualizado pelo modelo");
    assert.equal(contratoTemEdicaoManual(c), true, "continua personalizado");
  });

  it("preserva o texto personalizado ate na regeneracao com o modelo digital", async () => {
    const r = await reserva();
    const id = await ensureContract(r, 1);
    await salvarCorpoManual(id, 1, "PERSONALIZADO");
    const resultado = await regenerarCorpoContrato(await contrato(id), true, 1);
    assert.equal(resultado.manual, true);
    const c = await contrato(id);
    assert.equal(c.body, "PERSONALIZADO");
    assert.ok(c.body_generated?.includes("MODELO DIGITAL"), "guardou o novo texto do modelo digital");
  });

  it("contrato ainda no texto do modelo e regerado com os dados atuais", async () => {
    const r = await reserva(19000);
    const id = await ensureContract(r, 1);
    assert.ok((await contrato(id)).body.includes(money(19000)));

    // a reserva muda depois da geracao: regerar deve refletir o novo total
    await run(`UPDATE reservations SET total_cents = 25000 WHERE id = ?`, [r]);
    const resultado = await regenerarCorpoContrato(await contrato(id), false, 1);
    assert.deepEqual(resultado, { atualizado: true, manual: false });

    const c = await contrato(id);
    assert.ok(c.body.includes(money(25000)), "total atualizado");
    assert.equal(c.body_generated, c.body, "texto do modelo acompanha");
    assert.equal(c.body_manual_at, null);
  });

  it("contrato antigo (sem as colunas novas) segue o comportamento de antes", async () => {
    const r = await reserva(19000);
    const id = await insert(
      `INSERT INTO contracts (number, reservation_id, status, body, company_id) VALUES ('CTR-OLD',?,'pendente','TEXTO ANTIGO',1)`,
      [r],
    );
    const resultado = await regenerarCorpoContrato(await contrato(id), false, 1);
    assert.deepEqual(resultado, { atualizado: true, manual: false }, "sem marcacao, regera como sempre");
    assert.ok((await contrato(id)).body.includes(money(19000)));
  });

  it("texto do modelo alterado depois da edicao continua sem apagar a edicao", async () => {
    const r = await reserva();
    const id = await ensureContract(r, 1);
    await salvarCorpoManual(id, 1, "MINHA REDACAO");
    await setSettings({ contract_template: "MODELO NOVO - {{contrato}}" });
    await regenerarCorpoContrato(await contrato(id), false, 1);
    const c = await contrato(id);
    assert.equal(c.body, "MINHA REDACAO");
    assert.ok(c.body_generated?.startsWith("MODELO NOVO"), "o modelo novo entra como referencia");
  });
});

describe("link publico", () => {
  /** Registro no formato que porToken devolve para a pagina publica. */
  function registro(c: any) {
    return {
      contract_id: c.id,
      company_id: 1,
      body: c.body,
      body_frozen_at: c.body_frozen_at ?? null,
      body_manual_at: c.body_manual_at ?? null,
      status: "pendente",
      contract_status: "pendente",
      expires_at: null,
    };
  }

  it("nao reescreve o texto personalizado ao abrir o link", async () => {
    const r = await reserva();
    const id = await ensureContract(r, 1);
    await salvarCorpoManual(id, 1, "TEXTO QUE O CLIENTE DEVE LER");
    const c = await contrato(id);

    const aberto = await congelarCorpoAoAbrir(registro(c));
    assert.equal(aberto.body, "TEXTO QUE O CLIENTE DEVE LER", "o cliente le a versao editada");
    const depois = await contrato(id);
    assert.equal(depois.body, "TEXTO QUE O CLIENTE DEVE LER", "o banco continua com a versao editada");
    assert.ok(depois.body_frozen_at, "a versao lida fica congelada a partir da abertura");
  });

  it("abrir o link de novo nao muda o texto ja lido", async () => {
    const r = await reserva();
    const id = await ensureContract(r, 1);
    await salvarCorpoManual(id, 1, "VERSAO LIDA");
    await congelarCorpoAoAbrir(registro(await contrato(id)));

    await salvarCorpoManual(id, 1, "VERSAO POSTERIOR");
    const segunda = await congelarCorpoAoAbrir(registro(await contrato(id)));
    assert.equal(segunda.body, "VERSAO POSTERIOR", "a leitura publica reflete a versao vigente");
  });

  it("contrato sem edicao manual continua sendo renderizado pelo modelo digital", async () => {
    const r = await reserva();
    const id = await ensureContract(r, 1);
    const aberto = await congelarCorpoAoAbrir(registro(await contrato(id)));
    assert.ok(aberto.body.includes("MODELO DIGITAL"), "comportamento de sempre preservado");
    const depois = await contrato(id);
    assert.equal(depois.body, aberto.body, "o corpo congelado e o das leituras seguintes");
    assert.ok(depois.body_frozen_at);
  });
});
