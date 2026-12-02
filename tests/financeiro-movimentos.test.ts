/**
 * Financeiro: lançamentos manuais, edição, exclusão, extrato por conta e
 * isolamento entre empresas — com SQL real (migrations completas no SQLite).
 *
 * O que estes testes protegem:
 *  * conta/categoria gravadas nos livros certos (payments/expenses);
 *  * saldo individual e consolidado sempre recalculados;
 *  * edição de valor/data refletindo no extrato sem campo derivado;
 *  * recusa de editar/excluir lançamento com origem em outro módulo;
 *  * exclusão de baixa reabrindo a parcela na MESMA transação;
 *  * transferência fora de receita/despesa e presente nos dois extratos;
 *  * conta/lançamento de outra empresa invisível (multi-tenant).
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createTestDb } from "./helpers/d1.ts";
import { insert, one } from "../src/lib/db.ts";
import {
  criarEntradaManual,
  criarSaidaManual,
  editarEntradaManual,
  editarSaidaManual,
  excluirEntradaManual,
  excluirSaidaManual,
  motivoNaoIndependente,
  notasDoMovimento,
  separarNotas,
  validarMovimento,
  type DadosMovimento,
} from "../src/lib/lancamentos.ts";
import { extratoDaConta, resumoContas } from "../src/lib/extrato.ts";

const EMPRESA = 1;
let conta = 0;
let contaB = 0;
let usuario = 0;

async function cenario() {
  createTestDb();
  usuario = await insert(
    `INSERT INTO users (name, username, password_hash, role) VALUES ('Op','op','x','admin')`,
  );
  conta = await insert(
    `INSERT INTO financial_accounts (name, kind, initial_balance_cents, company_id) VALUES ('Banco A','banco',100000,${EMPRESA})`,
  );
  contaB = await insert(
    `INSERT INTO financial_accounts (name, kind, initial_balance_cents, company_id) VALUES ('Banco B','banco',0,${EMPRESA})`,
  );
}

function movimento(over: Partial<DadosMovimento> = {}): DadosMovimento {
  return {
    descricao: "Aporte dos sócios",
    valorCents: 50000,
    data: "2026-03-01",
    contaId: conta,
    categoria: "Aporte de capital",
    method: "pix",
    userId: usuario,
    companyId: EMPRESA,
    ...over,
  };
}

/* ------------------------------------------------------------------ */
/* Lançamento manual independente                                      */
/* ------------------------------------------------------------------ */

describe("entrada manual independente", () => {
  beforeEach(cenario);

  it("grava em payments com categoria e conta, sem reserva nem cliente", async () => {
    const r = await criarEntradaManual(movimento({ observacao: "sócio 1" }));
    assert.equal(r.erro, null);
    assert.ok(r.id);

    const p = await one<any>(`SELECT * FROM payments WHERE id = ?`, [r.id]);
    assert.equal(p.amount_cents, 50000);
    assert.equal(p.category, "Aporte de capital");
    assert.equal(p.account_id, conta);
    assert.equal(p.reservation_id, null);
    assert.equal(p.freight_id, null);
    assert.equal(p.entry_id, null);
    assert.equal(p.transfer_group, null);
    assert.equal(p.notes, "Aporte dos sócios | sócio 1");
  });

  it("entra no saldo da conta (inicial + entradas) e no extrato", async () => {
    await criarEntradaManual(movimento());
    const { contas } = await resumoContas(EMPRESA, "2026-03-01", "2026-03-31");
    const c = contas.find((x) => x.id === conta);
    assert.equal(c?.saldoCents, 150000);

    const e = await extratoDaConta(
      { contaId: conta, de: "2026-03-01", ate: "2026-03-31" },
      EMPRESA,
    );
    assert.ok(e);
    assert.equal(e.saldoInicialCents, 100000);
    assert.equal(e.saldoFinalCents, 150000);
    assert.equal(e.linhas.length, 1);
    assert.equal(e.linhas[0].tipo, "entrada");
    assert.equal(e.linhas[0].categoria, "Aporte de capital");
    assert.equal(e.linhas[0].editavel, true);
  });

  it("recusa valor zero/negativo, data inválida e descrição vazia", async () => {
    assert.match(String(validarMovimento({ descricao: "", valorCents: 100, data: "2026-03-01" })), /descri/i);
    assert.match(String(validarMovimento({ descricao: "x", valorCents: 0, data: "2026-03-01" })), /maior que zero/i);
    assert.match(String(validarMovimento({ descricao: "x", valorCents: 100, data: "2026-02-31" })), /data/i);

    const r = await criarEntradaManual(movimento({ valorCents: 0 }));
    assert.ok(r.erro);
    assert.equal(r.id, null);
  });

  it("recusa conta de outra empresa (isolamento)", async () => {
    await insert(`INSERT INTO companies (name, active) VALUES ('Outra Empresa', 1)`);
    const alheia = await insert(
      `INSERT INTO financial_accounts (name, kind, company_id) VALUES ('Conta Dela','banco',2)`,
    );
    const r = await criarEntradaManual(movimento({ contaId: alheia }));
    assert.match(String(r.erro), /não encontrada nesta empresa/i);
    assert.equal(r.id, null);
  });
});

describe("saída manual", () => {
  beforeEach(cenario);

  it("grava em expenses e derruba o saldo da conta", async () => {
    const r = await criarSaidaManual(
      movimento({ descricao: "Combustível", valorCents: 30000, categoria: "Combustível" }),
    );
    assert.equal(r.erro, null);

    const x = await one<any>(`SELECT * FROM expenses WHERE id = ?`, [r.id]);
    assert.equal(x.amount_cents, 30000);
    assert.equal(x.category, "Combustível");
    assert.equal(x.account_id, conta);
    assert.equal(x.entry_id, null);

    const { contas } = await resumoContas(EMPRESA, "2026-03-01", "2026-03-31");
    assert.equal(contas.find((c) => c.id === conta)?.saldoCents, 70000);
  });

  it("preserva o vínculo informativo com reserva e recusa reserva de outra empresa", async () => {
    const cliente = await insert(`INSERT INTO customers (name, phone) VALUES ('Cliente','11')`);
    const reserva = await insert(
      `INSERT INTO reservations (number, customer_id, status, event_date, total_cents, company_id)
       VALUES ('L-1', ?, 'confirmada', '2026-03-10', 10000, ?)`,
      [cliente, EMPRESA],
    );
    const r = await criarSaidaManual(movimento({ reservationId: reserva }));
    assert.equal(r.erro, null);
    assert.equal((await one<any>(`SELECT reservation_id FROM expenses WHERE id = ?`, [r.id])).reservation_id, reserva);

    const r2 = await criarSaidaManual(movimento({ reservationId: 99999 }));
    assert.match(String(r2.erro), /reserva não encontrada/i);
  });
});

/* ------------------------------------------------------------------ */
/* Edição                                                              */
/* ------------------------------------------------------------------ */

describe("edição de lançamentos", () => {
  beforeEach(cenario);

  it("altera valor e data de entrada manual e o extrato acompanha", async () => {
    const r = await criarEntradaManual(movimento({ valorCents: 50000, data: "2026-03-05" }));
    const erro = await editarEntradaManual(Number(r.id), EMPRESA, {
      ...movimento({ valorCents: 65000, data: "2026-03-20" }),
    });
    assert.equal(erro, null);

    const p = await one<any>(`SELECT amount_cents, paid_at FROM payments WHERE id = ?`, [r.id]);
    assert.equal(p.amount_cents, 65000);
    assert.equal(p.paid_at, "2026-03-20");

    // fora de março: o saldo do período não tem mais a linha
    const marco = await extratoDaConta({ contaId: conta, de: "2026-03-01", ate: "2026-03-10" }, EMPRESA);
    assert.equal(marco?.linhas.length, 0);
    assert.equal(marco?.saldoFinalCents, 100000);

    const abril = await extratoDaConta({ contaId: conta, de: "2026-03-15", ate: "2026-03-31" }, EMPRESA);
    assert.equal(abril?.linhas.length, 1);
    assert.equal(abril?.saldoFinalCents, 165000);
  });

  it("altera valor de saída manual sem tocar em outro lançamento", async () => {
    const r = await criarSaidaManual(movimento({ descricao: "Energia", valorCents: 55000 }));
    const outro = await criarSaidaManual(movimento({ descricao: "Internet", valorCents: 10000 }));

    const erro = await editarSaidaManual(Number(r.id), EMPRESA, movimento({ valorCents: 50000 }));
    assert.equal(erro, null);

    assert.equal((await one<any>(`SELECT amount_cents FROM expenses WHERE id = ?`, [r.id])).amount_cents, 50000);
    assert.equal((await one<any>(`SELECT amount_cents FROM expenses WHERE id = ?`, [outro.id])).amount_cents, 10000);
  });

  it("recusa editar recebimento originado de reserva, parcela, transferência ou estorno", async () => {
    const cliente = await insert(`INSERT INTO customers (name, phone) VALUES ('Cliente','11')`);
    const reserva = await insert(
      `INSERT INTO reservations (number, customer_id, status, event_date, total_cents, company_id)
       VALUES ('L-2', ?, 'confirmada', '2026-03-10', 10000, ?)`,
      [cliente, EMPRESA],
    );
    const daReserva = await insert(
      `INSERT INTO payments (reservation_id, amount_cents, method, paid_at, company_id)
       VALUES (?,5000,'pix','2026-03-02',?)`,
      [reserva, EMPRESA],
    );
    const erroReserva = await editarEntradaManual(daReserva, EMPRESA, movimento());
    assert.match(String(erroReserva), /reserva/i);

    const parcela = await insert(
      `INSERT INTO financial_entries (number, direction, origin, category, description, amount_cents, due_date, company_id)
       VALUES ('REC-900','receber','locacao','Locacao','Parcela',5000,'2026-03-10',?)`,
      [EMPRESA],
    );
    const daParcela = await insert(
      `INSERT INTO payments (reservation_id, amount_cents, method, paid_at, entry_id, company_id)
       VALUES (?,5000,'pix','2026-03-02',?,?)`,
      [reserva, parcela, EMPRESA],
    );
    assert.match(String(await editarEntradaManual(daParcela, EMPRESA, movimento())), /parcela/i);

    const doLado = await insert(
      `INSERT INTO payments (amount_cents, method, paid_at, account_id, transfer_group, company_id)
       VALUES (-9000,'transferencia','2026-03-02',?,'TF-1-aaaa',?)`,
      [conta, EMPRESA],
    );
    assert.match(String(await editarEntradaManual(doLado, EMPRESA, movimento())), /transferência/i);
  });

  it("recusa editar o estorno e a saída estornada", async () => {
    const entrada = await criarEntradaManual(movimento());
    const estorno = await insert(
      `INSERT INTO payments (amount_cents, method, paid_at, notes, refund_of_payment_id, company_id)
       VALUES (-50000,'pix','2026-03-03','Estorno',?,?)`,
      [entrada.id, EMPRESA],
    );
    assert.match(String(await editarEntradaManual(estorno, EMPRESA, movimento())), /estorno/i);

    const saida = await insert(
      `INSERT INTO expenses (date, category, description, amount_cents, status, company_id)
       VALUES ('2026-03-03','Outros','Estorno',-1000,'estorno',?)`,
      [EMPRESA],
    );
    assert.match(String(await editarSaidaManual(saida, EMPRESA, movimento())), /estorno/i);
  });
});

/* ------------------------------------------------------------------ */
/* Exclusão                                                            */
/* ------------------------------------------------------------------ */

describe("exclusão", () => {
  beforeEach(cenario);

  it("exclui entrada independente e o saldo volta ao anterior", async () => {
    const r = await criarEntradaManual(movimento());
    const res = await excluirEntradaManual(Number(r.id), EMPRESA);
    assert.ok("ok" in res);
    assert.equal(await one<any>(`SELECT id FROM payments WHERE id = ?`, [r.id]), undefined);

    const { contas } = await resumoContas(EMPRESA, "2026-03-01", "2026-03-31");
    assert.equal(contas.find((c) => c.id === conta)?.saldoCents, 100000);
  });

  it("recusa excluir entrada com origem em reserva", async () => {
    const cliente = await insert(`INSERT INTO customers (name, phone) VALUES ('Cliente','11')`);
    const reserva = await insert(
      `INSERT INTO reservations (number, customer_id, status, event_date, total_cents, company_id)
       VALUES ('L-3', ?, 'confirmada', '2026-03-10', 10000, ?)`,
      [cliente, EMPRESA],
    );
    const p = await insert(
      `INSERT INTO payments (reservation_id, amount_cents, method, paid_at, company_id)
       VALUES (?,5000,'pix','2026-03-02',?)`,
      [reserva, EMPRESA],
    );
    const res = await excluirEntradaManual(p, EMPRESA);
    assert.ok("erro" in res);
    assert.ok(await one<any>(`SELECT id FROM payments WHERE id = ?`, [p]));
  });

  it("exclui baixa de conta a pagar e reabre a parcela na mesma transação", async () => {
    const entry = await insert(
      `INSERT INTO financial_entries (number, direction, origin, category, description, amount_cents, due_date, status, company_id)
       VALUES ('PAG-900','pagar','despesa','Compras','Compra',10000,'2026-03-10','quitada',?)`,
      [EMPRESA],
    );
    const saida = await insert(
      `INSERT INTO expenses (date, category, description, amount_cents, status, entry_id, account_id, company_id)
       VALUES ('2026-03-10','Compras','Compra',10000,'pago',?,?,?)`,
      [entry, conta, EMPRESA],
    );

    const erro = await excluirSaidaManual(saida, EMPRESA);
    assert.equal(erro, null);
    assert.equal(await one<any>(`SELECT id FROM expenses WHERE id = ?`, [saida]), undefined);
    assert.equal((await one<any>(`SELECT status FROM financial_entries WHERE id = ?`, [entry])).status, "aberta");
  });

  it("recusa saída de outra empresa", async () => {
    await insert(`INSERT INTO companies (name, active) VALUES ('Outra Empresa', 1)`);
    const alheia = await insert(
      `INSERT INTO expenses (date, category, amount_cents, company_id) VALUES ('2026-03-01','X',100,2)`,
    );
    assert.match(String(await excluirSaidaManual(alheia, EMPRESA)), /não encontrada/i);
  });
});

/* ------------------------------------------------------------------ */
/* Extrato                                                             */
/* ------------------------------------------------------------------ */

describe("extrato da conta", () => {
  beforeEach(cenario);

  it("mostra entradas, saídas e transferências com saldo após cada linha", async () => {
    await criarEntradaManual(movimento({ valorCents: 30000, data: "2026-03-02" }));
    await criarSaidaManual(movimento({ descricao: "Combustível", valorCents: 5000, data: "2026-03-10" }));

    // transferência: débito na conta A, crédito na conta B, mesmo grupo
    const grupo = "TF-1-11111111-2222-3333-4444-555555555555";
    await insert(
      `INSERT INTO payments (amount_cents, method, paid_at, notes, account_id, transfer_group, company_id)
       VALUES (-10000,'transferencia','2026-03-15','Transferência para Banco B',?,?,?)`,
      [conta, grupo, EMPRESA],
    );
    await insert(
      `INSERT INTO payments (amount_cents, method, paid_at, notes, account_id, transfer_group, company_id)
       VALUES (10000,'transferencia','2026-03-15','Transferência recebida de Banco A',?,?,?)`,
      [contaB, grupo, EMPRESA],
    );

    const eA = await extratoDaConta({ contaId: conta, de: "2026-03-01", ate: "2026-03-31" }, EMPRESA);
    assert.ok(eA);
    assert.equal(eA.saldoInicialCents, 100000);
    assert.equal(eA.saldoFinalCents, 115000); // 100.000 + 30.000 − 5.000 − 10.000
    assert.equal(eA.entradasCents, 30000, "transferência não é receita");
    assert.equal(eA.saidasCents, 5000, "transferência não é despesa");
    assert.equal(eA.linhas.length, 3);

    // ordem mais recente primeiro, com o saldo correto de cada linha
    const porData = [...eA.linhas].reverse();
    assert.equal(porData[0].saldoCents, 130000);
    assert.equal(porData[1].saldoCents, 125000);
    assert.equal(porData[2].tipo, "transferencia");
    assert.equal(porData[2].saldoCents, 115000);

    const eB = await extratoDaConta({ contaId: contaB, de: "2026-03-01", ate: "2026-03-31" }, EMPRESA);
    assert.equal(eB?.saldoFinalCents, 10000, "o outro lado da transferência aparece no extrato de destino");

    const { contas } = await resumoContas(EMPRESA, "2026-03-01", "2026-03-31");
    const totalContas = contas.reduce((s, c) => s + c.saldoCents, 0);
    assert.equal(totalContas, 125000, "transferência não muda o total consolidado");
  });

  it("filtra por tipo, categoria e descrição sem alterar o saldo real", async () => {
    await criarEntradaManual(movimento({ descricao: "Aporte", categoria: "Aporte de capital", valorCents: 30000 }));
    await criarSaidaManual(movimento({ descricao: "Combustível", categoria: "Combustível", valorCents: 5000 }));

    const soSaidas = await extratoDaConta(
      { contaId: conta, de: "2026-03-01", ate: "2026-03-31", tipo: "saida" },
      EMPRESA,
    );
    assert.equal(soSaidas?.linhas.length, 1);
    assert.equal(soSaidas?.linhas[0].descricao, "Combustível");
    assert.equal(soSaidas?.saldoFinalCents, 125000, "o saldo do período ignora o filtro de exibição");

    const porCategoria = await extratoDaConta(
      { contaId: conta, de: "2026-03-01", ate: "2026-03-31", categoria: "Aporte de capital" },
      EMPRESA,
    );
    assert.equal(porCategoria?.linhas.length, 1);

    const busca = await extratoDaConta(
      { contaId: conta, de: "2026-03-01", ate: "2026-03-31", busca: "combust" },
      EMPRESA,
    );
    assert.equal(busca?.linhas.length, 1);
  });

  it("saldo inicial considera tudo o que passou antes do período", async () => {
    await criarEntradaManual(movimento({ valorCents: 20000, data: "2026-01-10" }));
    await criarSaidaManual(movimento({ valorCents: 5000, data: "2026-02-10" }));
    await criarEntradaManual(movimento({ valorCents: 7000, data: "2026-03-10" }));

    const marco = await extratoDaConta({ contaId: conta, de: "2026-03-01", ate: "2026-03-31" }, EMPRESA);
    assert.equal(marco?.saldoInicialCents, 115000); // 100.000 + 20.000 − 5.000
    assert.equal(marco?.saldoFinalCents, 122000);
  });

  it("extrato de conta de outra empresa é nulo (isolamento)", async () => {
    await insert(`INSERT INTO companies (name, active) VALUES ('Outra Empresa', 1)`);
    const alheia = await insert(
      `INSERT INTO financial_accounts (name, kind, company_id) VALUES ('Conta Dela','banco',2)`,
    );
    const e = await extratoDaConta({ contaId: alheia, de: "2026-03-01", ate: "2026-03-31" }, EMPRESA);
    assert.equal(e, null);
  });
});

/* ------------------------------------------------------------------ */
/* Regras puras                                                        */
/* ------------------------------------------------------------------ */

describe("regras de origem e notas", () => {
  it("identifica cada origem que não pode ser editada pelo financeiro", () => {
    const base = {
      amount_cents: 1000,
      reservation_id: null,
      freight_id: null,
      entry_id: null,
      transfer_group: null,
      refund_of_payment_id: null,
    };
    assert.equal(motivoNaoIndependente(base), null);
    assert.match(String(motivoNaoIndependente({ ...base, transfer_group: "TF-1-x" })), /transferência/i);
    assert.match(String(motivoNaoIndependente({ ...base, refund_of_payment_id: 4 })), /estorno/i);
    assert.match(String(motivoNaoIndependente({ ...base, entry_id: 9 })), /parcela/i);
    assert.match(String(motivoNaoIndependente({ ...base, reservation_id: 3 })), /reserva/i);
    assert.match(String(motivoNaoIndependente({ ...base, freight_id: 2 })), /frete/i);
    assert.match(String(motivoNaoIndependente({ ...base, amount_cents: -1000 })), /negativos/i);
  });

  it("descrição e observação voltam separadas do que foi gravado", () => {
    const notas = notasDoMovimento("Aporte", "sócio 1");
    assert.equal(notas, "Aporte | sócio 1");
    assert.deepEqual(separarNotas(notas), { descricao: "Aporte", observacao: "sócio 1" });
    assert.deepEqual(separarNotas("Sem observação"), { descricao: "Sem observação", observacao: "" });
  });

  it("movimento sem conta é aceito e fica fora dos saldos (aviso na tela)", async () => {
    createTestDb();
    usuario = await insert(`INSERT INTO users (name, username, password_hash, role) VALUES ('Op','op','x','admin')`);
    const r = await criarEntradaManual({
      descricao: "Dinheiro na gaveta",
      valorCents: 10000,
      data: "2026-03-01",
      contaId: null,
      categoria: "Outras entradas",
      method: "dinheiro",
      userId: usuario,
      companyId: 1,
    });
    assert.equal(r.erro, null);
    const p = await one<any>(`SELECT account_id FROM payments WHERE id = ?`, [r.id]);
    assert.equal(p.account_id, null, "sem conta vinculada");
    // a conta padrão da migration 0018 existe, mas nenhum lançamento entrou nela
    const { contas, semConta } = await resumoContas(1, "2026-03-01", "2026-03-31");
    assert.ok(contas.every((c) => c.movimentos === 0));
    assert.equal(semConta, 1, "o lançamento sem conta é contado à parte");
  });
});
