/**
 * Variaveis de percentual do contrato: {{percentual_adiantamento}} e
 * {{percentual_saldo}}.
 *
 * Regra de negocio coberta aqui:
 *   - o percentual de adiantamento do contrato e o REALMENTE RECEBIDO
 *     (adiantamentos pagos / total da reserva), quando existe algum;
 *   - sem adiantamento pago, vale o percentual padrao da empresa
 *     (Configuracoes > Empresa, advance_percent);
 *   - o saldo e sempre 100% - adiantamento;
 *   - so dinheiro confirmado conta: previsao em aberto, pagamento comum,
 *     cancelamento e estorno nao entram;
 *   - o total e o MESMO de {{valor_total}} (reservations.total_cents), com
 *     frete ja na composicao;
 *   - as variaveis financeiras antigas nao mudam de comportamento e contratos
 *     ja gerados nao sao recalculados.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createTestDb } from "./helpers/d1.ts";
import { insert, one } from "../src/lib/db.ts";
import { setSettings } from "../src/lib/settings.ts";
import { buildContractBody, buildContractBodyDigital, ensureContract } from "../src/lib/contracts.ts";
import {
  adiantamentosRecebidos,
  cancelarAdiantamentoAgendado,
  confirmarAdiantamento,
  criarAdiantamento,
  percentuaisContrato,
} from "../src/lib/receber.ts";
import { estornarPagamento } from "../src/lib/estornos.ts";
import { money } from "../src/lib/format.ts";

/* ------------------------------------------------------------------ */
/* Cenario                                                             */
/* ------------------------------------------------------------------ */

let seq = 0;
let cliente = 0;

async function reserva(totalCents = 10000, extra: { items?: number; freight?: number } = {}): Promise<number> {
  seq++;
  return await insert(
    `INSERT INTO reservations (number, customer_id, status, event_date, items_cents, freight_cents, total_cents)
     VALUES (?,?,'confirmada','2026-10-10',?,?,?)`,
    [
      `LIMA-${String(seq).padStart(3, "0")}`,
      cliente,
      extra.items ?? totalCents,
      extra.freight ?? 0,
      totalCents,
    ],
  );
}

const MODELO = "AD: {{percentual_adiantamento}} | S: {{percentual_saldo}}";
const MODELO_ANTIGO = "Total: {{valor_total}} | Adiantamento: {{adiantamento_valor}} | Saldo: {{valor_saldo}}";

async function cenario() {
  createTestDb();
  seq = 0;
  await insert(`INSERT INTO users (id, name, username, password_hash, role) VALUES (1,'Op','op','x','admin')`);
  cliente = await insert(`INSERT INTO customers (name, phone) VALUES ('Joao da Silva','11999990000')`);
  await setSettings({ advance_percent: "30", contract_template: MODELO, contract_template_digital: MODELO });
}

/** Adiantamento recebido no ato: grava so o pagamento (cenario A). */
async function adiantamentoPagoNoAto(reservationId: number, amountCents: number) {
  const erro = await criarAdiantamento({
    reservationId,
    amountCents,
    imediato: true,
    dataPrevista: "2026-10-06",
    method: "pix",
    userId: 1,
  });
  assert.equal(erro, null, "adiantamento no ato sem erro");
}

/** Adiantamento agendado (previsao em aberto, ainda nao recebido). */
async function adiantamentoAgendado(reservationId: number, amountCents: number) {
  const erro = await criarAdiantamento({
    reservationId,
    amountCents,
    imediato: false,
    dataPrevista: "2026-10-06",
    method: "pix",
    userId: 1,
  });
  assert.equal(erro, null, "adiantamento agendado sem erro");
}

/** Confirma o recebimento do adiantamento agendado (vira pagamento). */
async function receberAdiantamento(reservationId: number) {
  const row = await one<any>(
    `SELECT id FROM financial_entries WHERE reservation_id = ? AND category = 'Adiantamento' AND status = 'aberta'`,
    [reservationId],
  );
  assert.ok(row, "ha um adiantamento em aberto");
  assert.equal(await confirmarAdiantamento(row.id, { paidAt: "2026-10-06", userId: 1 }), null);
  return row.id as number;
}

/** Pagamento comum da reserva — nao e adiantamento. */
async function pagamentoComum(reservationId: number, amountCents: number, notes = "saldo") {
  await insert(
    `INSERT INTO payments (reservation_id, amount_cents, method, paid_at, notes, company_id)
     VALUES (?,?,'pix','2026-10-07',?,1)`,
    [reservationId, amountCents, notes],
  );
}

async function doisFormatos(reservationId: number) {
  return {
    papel: await buildContractBody(reservationId, "CTR-001"),
    digital: await buildContractBodyDigital(reservationId, "CTR-001", 1),
  };
}

/** Os dois formatos carregam exatamente os percentuais esperados. */
function conferir(corpos: { papel: string; digital: string }, adiantamento: string, saldo: string) {
  for (const [rotulo, corpo] of [
    ["impressao", corpos.papel],
    ["digital", corpos.digital],
  ] as const) {
    assert.ok(corpo.includes(`AD: ${adiantamento} | S: ${saldo}`), `${rotulo}: "${corpo}"`);
    assert.ok(!corpo.includes("{{"), `${rotulo}: nenhuma variavel sobra literal`);
    assert.ok(!/undefined|null|NaN/.test(corpo), `${rotulo}: nada de undefined/null/NaN em "${corpo}"`);
  }
}

/* ------------------------------------------------------------------ */
/* 1 a 5. Cenarios obrigatorios de percentual                          */
/* ------------------------------------------------------------------ */

describe("percentual pelo padrao da empresa (sem adiantamento pago)", () => {
  beforeEach(cenario);

  it("Cenario A: 30% padrao e 0 pago -> 30% / 70%", async () => {
    const r = await reserva(100000);
    conferir(await doisFormatos(r), "30%", "70%");
    assert.equal(await adiantamentosRecebidos(r), 0);
  });

  it("percentual padrao diferente de 30% (40%) -> 40% / 60%", async () => {
    await setSettings({ advance_percent: "40", contract_template: MODELO, contract_template_digital: MODELO });
    conferir(await doisFormatos(await reserva(100000)), "40%", "60%");
  });

  it("percentual padrao com decimal (12,5%) -> 12,5% / 87,5%", async () => {
    await setSettings({ advance_percent: "12.5", contract_template: MODELO, contract_template_digital: MODELO });
    conferir(await doisFormatos(await reserva(80000)), "12,5%", "87,5%");
  });

  it("sem percentual padrao configurado -> 0% / 100%", async () => {
    await setSettings({ advance_percent: "", contract_template: MODELO, contract_template_digital: MODELO });
    conferir(await doisFormatos(await reserva(100000)), "0%", "100%");
  });
});

describe("percentual pelo adiantamento efetivamente pago", () => {
  beforeEach(cenario);

  it("Cenario B: 30% pago -> 30% / 70%", async () => {
    const r = await reserva(100000);
    await adiantamentoPagoNoAto(r, 30000);
    conferir(await doisFormatos(r), "30%", "70%");
  });

  it("Cenario C: 50% pago -> 50% / 50%", async () => {
    const r = await reserva(100000);
    await adiantamentoPagoNoAto(r, 50000);
    conferir(await doisFormatos(r), "50%", "50%");
  });

  it("Cenario D: 20% pago -> 20% / 80%", async () => {
    const r = await reserva(100000);
    await adiantamentoPagoNoAto(r, 20000);
    conferir(await doisFormatos(r), "20%", "80%");
  });

  it("Cenario E: 100% pago -> 100% / 0%", async () => {
    const r = await reserva(100000);
    await adiantamentoPagoNoAto(r, 100000);
    conferir(await doisFormatos(r), "100%", "0%");
  });

  it("adiantamento agendado e CONFIRMADO conta como pago (45% -> 45% / 55%)", async () => {
    const r = await reserva(100000);
    await adiantamentoAgendado(r, 45000);
    assert.equal(await adiantamentosRecebidos(r), 0, "agendado ainda nao e dinheiro");
    await receberAdiantamento(r);
    conferir(await doisFormatos(r), "45%", "55%");
  });

  it("multiplos adiantamentos pagos somam (20% + 10% -> 30% / 70%)", async () => {
    const r = await reserva(100000);
    await adiantamentoPagoNoAto(r, 20000);
    await adiantamentoAgendado(r, 10000);
    await receberAdiantamento(r);
    assert.equal(await adiantamentosRecebidos(r), 30000);
    conferir(await doisFormatos(r), "30%", "70%");
  });

  it("valores decimais: R$ 100,00 de R$ 300,00 -> 33,33% / 66,67%", async () => {
    const r = await reserva(30000);
    await adiantamentoPagoNoAto(r, 10000);
    conferir(await doisFormatos(r), "33,33%", "66,67%");
  });

  it("arredonda a duas casas: R$ 33,33 de R$ 100,00 -> 33,33% / 66,67%", async () => {
    const r = await reserva(10000);
    await adiantamentoPagoNoAto(r, 3333);
    conferir(await doisFormatos(r), "33,33%", "66,67%");
  });
});

/* ------------------------------------------------------------------ */
/* 6. O que NAO conta como adiantamento pago                          */
/* ------------------------------------------------------------------ */

describe("somente adiantamento confirmado conta", () => {
  beforeEach(cenario);

  it("adiantamento agendado em aberto nao muda o percentual (padrao 30%)", async () => {
    const r = await reserva(100000);
    await adiantamentoAgendado(r, 50000);
    assert.equal(await adiantamentosRecebidos(r), 0);
    conferir(await doisFormatos(r), "30%", "70%");
  });

  it("adiantamento agendado CANCELADO nao conta", async () => {
    const r = await reserva(100000);
    await adiantamentoAgendado(r, 50000);
    const entry = await one<any>(
      `SELECT id FROM financial_entries WHERE reservation_id = ? AND category = 'Adiantamento' AND status = 'aberta'`,
      [r],
    );
    assert.equal(await cancelarAdiantamentoAgendado(entry.id), true);
    conferir(await doisFormatos(r), "30%", "70%");
  });

  it("pagamento comum da reserva nunca vira adiantamento", async () => {
    const r = await reserva(100000);
    await pagamentoComum(r, 50000, "entrada");
    assert.equal(await adiantamentosRecebidos(r), 0);
    conferir(await doisFormatos(r), "30%", "70%");
  });

  it("adiantamento ESTORNADO deixa de contar e volta ao padrao", async () => {
    const r = await reserva(100000);
    await adiantamentoPagoNoAto(r, 50000);
    const p = await one<any>(
      `SELECT id FROM payments WHERE reservation_id = ? AND notes = 'Adiantamento' AND amount_cents > 0`,
      [r],
    );
    const res = await estornarPagamento({ paymentId: p.id, companyId: 1, userId: 1 });
    assert.ok("ok" in res, JSON.stringify(res));
    assert.equal(await adiantamentosRecebidos(r), 0);
    conferir(await doisFormatos(r), "30%", "70%");
  });

  it("estorno de UM adiantamento nao derruba os demais (30% + 10%, estorna 10% -> 30%)", async () => {
    const r = await reserva(100000);
    await adiantamentoPagoNoAto(r, 30000);
    await adiantamentoPagoNoAto(r, 10000);
    const segundo = await one<any>(
      `SELECT id FROM payments WHERE reservation_id = ? AND notes = 'Adiantamento' ORDER BY id DESC LIMIT 1`,
      [r],
    );
    const res = await estornarPagamento({ paymentId: segundo.id, companyId: 1, userId: 1 });
    assert.ok("ok" in res, JSON.stringify(res));
    assert.equal(await adiantamentosRecebidos(r), 30000);
    conferir(await doisFormatos(r), "30%", "70%");
  });

  it("adiantamento de outra empresa nao entra na conta", async () => {
    const r = await reserva(100000);
    await adiantamentoPagoNoAto(r, 50000);
    assert.equal(await adiantamentosRecebidos(r, 1), 50000, "dono enxerga");
    assert.equal(await adiantamentosRecebidos(r, 2), 0, "outra empresa nao herda");
  });
});

/* ------------------------------------------------------------------ */
/* 7. Total da reserva: frete, zero e limites                          */
/* ------------------------------------------------------------------ */

describe("total da reserva usado no calculo", () => {
  beforeEach(cenario);

  it("frete faz parte do total (R$ 800 itens + R$ 200 frete; 50% pago -> 50% / 50%)", async () => {
    const r = await reserva(100000, { items: 80000, freight: 20000 });
    await adiantamentoPagoNoAto(r, 50000);
    assert.equal(await adiantamentosRecebidos(r), 50000);

    const modeloFrete = "TOTAL: {{valor_total}} | AD: {{percentual_adiantamento}} | S: {{percentual_saldo}}";
    await setSettings({ contract_template: modeloFrete, contract_template_digital: modeloFrete });
    const { papel, digital } = await doisFormatos(r);
    for (const corpo of [papel, digital]) {
      assert.ok(corpo.includes(`TOTAL: ${money(100000)} | AD: 50% | S: 50%`), `"${corpo}"`);
    }
  });

  it("total zero nao divide por zero: vale o padrao da empresa (30% / 70%)", async () => {
    const r = await reserva(0);
    conferir(await doisFormatos(r), "30%", "70%");
  });

  it("total zero e sem padrao configurado -> 0% / 100%, sem erro", async () => {
    await setSettings({ advance_percent: "", contract_template: MODELO, contract_template_digital: MODELO });
    const r = await reserva(0);
    conferir(await doisFormatos(r), "0%", "100%");
  });

  it("funcao pura protege contra percentual negativo e acima de 100", () => {
    assert.deepEqual(percentuaisContrato(10000, 20000, 30), { adiantamento: 100, saldo: 0 });
    assert.deepEqual(percentuaisContrato(0, 5000, 30), { adiantamento: 30, saldo: 70 });
    assert.deepEqual(percentuaisContrato(-100, 5000, 30), { adiantamento: 30, saldo: 70 });
    assert.deepEqual(percentuaisContrato(10000, 0, -10), { adiantamento: 0, saldo: 100 });
    assert.deepEqual(percentuaisContrato(10000, 0, 150), { adiantamento: 100, saldo: 0 });
    assert.deepEqual(percentuaisContrato(NaN, NaN, NaN), { adiantamento: 0, saldo: 100 });
  });
});

/* ------------------------------------------------------------------ */
/* 8. Compatibilidade com as variaveis e contratos existentes          */
/* ------------------------------------------------------------------ */

describe("compatibilidade", () => {
  beforeEach(cenario);

  it("{{adiantamento_valor}} e {{valor_saldo}} continuam pela condicao comercial", async () => {
    await setSettings({
      advance_percent: "30",
      contract_template: MODELO_ANTIGO,
      contract_template_digital: MODELO_ANTIGO,
    });
    const r = await reserva(100000);
    // agendado e NAO recebido: percentual novo fica no padrao (30%), mas as
    // variaveis antigas continuam mostrando a condicao combinada (R$ 500)
    await adiantamentoAgendado(r, 50000);

    const { papel, digital } = await doisFormatos(r);
    for (const corpo of [papel, digital]) {
      assert.ok(corpo.includes(`Adiantamento: ${money(50000)}`), `"${corpo}"`);
      assert.ok(corpo.includes(`Saldo: ${money(50000)}`), `"${corpo}"`);
      assert.ok(corpo.includes(`Total: ${money(100000)}`));
    }
  });

  it("contrato ja gerado nao e recalculado quando entra um adiantamento", async () => {
    const r = await reserva(100000);
    const id = await ensureContract(r, 1);
    const antes = await one<any>(`SELECT body FROM contracts WHERE id = ?`, [id]);
    assert.ok(String(antes.body).includes("AD: 30% | S: 70%"), `"${antes.body}"`);

    await adiantamentoPagoNoAto(r, 50000);

    const depois = await one<any>(`SELECT body FROM contracts WHERE id = ?`, [id]);
    assert.equal(depois.body, antes.body, "texto do contrato gerado fica intacto");

    // a proxima geracao, essa sim, usa os valores financeiros do momento
    conferir(await doisFormatos(r), "50%", "50%");
  });
});
