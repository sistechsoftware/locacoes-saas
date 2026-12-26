/**
 * Situacao do contrato nos cards da tela Reservas.
 *
 * Fonte de verdade: contrato vigente da reserva (mais recente nao cancelado e
 * nao substituido) + registro efetivo de assinatura no sistema. Estes testes
 * exercitam o SQL real usado pela listagem e pelo filtro.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createTestDb } from "./helpers/d1.ts";
import { all, insert, one, run, scalar } from "../src/lib/db.ts";
import { RESERVATION_SELECT, contractSituationWhere, contractSituationsForReservations } from "../src/lib/reservations.ts";
import { CONTRACT_SITUATION } from "../src/lib/domain.ts";
import { assinar, gerarLink } from "../src/lib/assinatura-db.ts";
import { regenerarCorpoContrato, substituirContrato } from "../src/lib/contracts.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const ENTRADA = { nome: "Joao Ribeiro", aceite: true, imagem: PNG };
const CONTEXTO = { ip: "203.0.113.10", userAgent: "Mozilla/5.0 (iPhone)" };

let seq = 0;

async function novaReserva(nomeCliente = "Joao Ribeiro", extra?: { status?: string; event_date?: string }) {
  const cliente = await insert(`INSERT INTO customers (name, phone) VALUES (?, '11999990000')`, [nomeCliente]);
  seq++;
  return await insert(
    `INSERT INTO reservations (number, customer_id, status, event_date, total_cents, company_id)
     VALUES (?, ?, ?, ?, 50000, 1)`,
    [
      `LIMA-${String(seq).padStart(3, "0")}`,
      cliente,
      extra?.status ?? "confirmada",
      extra?.event_date ?? "2026-12-31",
    ],
  );
}

async function novoContrato(reservationId: number, status = "pendente", companyId = 1) {
  seq++;
  return await insert(
    `INSERT INTO contracts (number, reservation_id, status, body, company_id) VALUES (?, ?, ?, 'Texto do contrato', ?)`,
    [`CTR-${String(seq).padStart(3, "0")}`, reservationId, status, companyId],
  );
}

async function cenarioBase() {
  createTestDb();
  seq = 0;
  await insert(`INSERT INTO users (id, name, username, password_hash, role) VALUES (1,'Op','op','x','admin')`);
  await run(
    `INSERT INTO company_settings (company_id, key, value) VALUES (1,'company_name','Locações para Festas Udi')
       ON CONFLICT(company_id, key) DO UPDATE SET value = excluded.value`,
  );
  await run(
    `INSERT INTO company_settings (company_id, key, value) VALUES (1,'company_doc','40.226.211/0001-61')
       ON CONFLICT(company_id, key) DO UPDATE SET value = excluded.value`,
  );
}

describe("situacao do contrato por reserva", () => {
  beforeEach(cenarioBase);

  it("1. reserva sem contrato gerado fica 'nao_gerado'", async () => {
    const reserva = await novaReserva();
    const mapa = await contractSituationsForReservations([reserva], 1);
    assert.equal(mapa.get(reserva), "nao_gerado");
  });

  it("2. contrato gerado e nao assinado fica 'aguardando' — inclusive com link enviado", async () => {
    const reserva = await novaReserva();
    const contrato = await novoContrato(reserva, "pendente");
    let mapa = await contractSituationsForReservations([reserva], 1);
    assert.equal(mapa.get(reserva), "aguardando", "so gerar nao pode contar como assinado");

    const link = await gerarLink(contrato, 1);
    assert.ok(link);
    await run(`UPDATE contracts SET status='enviado', sent_at=datetime('now','localtime') WHERE id=?`, [contrato]);
    mapa = await contractSituationsForReservations([reserva], 1);
    assert.equal(mapa.get(reserva), "aguardando", "enviado/visualizado/baixado nao e assinatura");

    // contrato de outra reserva nao contamina o resultado
    const outra = await novaReserva();
    const mapa2 = await contractSituationsForReservations([outra], 1);
    assert.equal(mapa2.get(outra), "nao_gerado");
  });

  it("3. assinatura concluida pelo fluxo real muda o card para 'assinado'", async () => {
    const reserva = await novaReserva();
    const contrato = await novoContrato(reserva, "pendente");
    const link = await gerarLink(contrato, 1);
    const r = await assinar(link!.token, ENTRADA, CONTEXTO);
    assert.equal(r.ok, true, r.erro);

    const mapa = await contractSituationsForReservations([reserva], 1);
    assert.equal(mapa.get(reserva), "assinado");
  });

  it("4a. regeneracao do texto de contrato pendente continua 'aguardando'", async () => {
    const reserva = await novaReserva();
    const produto = await insert(`INSERT INTO products (code, name, total_qty) VALUES ('MESA','Mesa',10)`);
    await insert(
      `INSERT INTO reservation_items (reservation_id, product_id, qty, unit_price_cents, subtotal_cents, company_id)
       VALUES (?,?,3,8067,24200,1)`,
      [reserva, produto],
    );
    const contrato = await novoContrato(reserva, "pendente");
    const c = await one<any>(`SELECT * FROM contracts WHERE id = ?`, [contrato]);
    const resultado = await regenerarCorpoContrato(c, false, 1);
    assert.equal(resultado.atualizado, true);

    const mapa = await contractSituationsForReservations([reserva], 1);
    assert.equal(mapa.get(reserva), "aguardando");
    assert.equal(await scalar<number>(`SELECT COUNT(*) FROM contract_signatures WHERE status='assinado'`), 0);
  });

  it("4b. contrato assinado substituido passa a 'aguardando'; assinatura antiga nao vale para o novo", async () => {
    const reserva = await novaReserva();
    const produto = await insert(`INSERT INTO products (code, name, total_qty) VALUES ('MESA','Mesa',10)`);
    await insert(
      `INSERT INTO reservation_items (reservation_id, product_id, qty, unit_price_cents, subtotal_cents, company_id)
       VALUES (?,?,3,8067,24200,1)`,
      [reserva, produto],
    );
    const contrato = await novoContrato(reserva, "pendente");
    const link = await gerarLink(contrato, 1);
    assert.equal((await assinar(link!.token, ENTRADA, CONTEXTO)).ok, true);

    let mapa = await contractSituationsForReservations([reserva], 1);
    assert.equal(mapa.get(reserva), "assinado");

    const sub = await substituirContrato(contrato, 1, { id: 1 }, "dados cadastrais atualizados");
    assert.ok(sub.ok);
    if (!sub.ok) return;

    // o contrato novo ainda nao tem assinatura, apesar da assinatura antiga existir
    mapa = await contractSituationsForReservations([reserva], 1);
    assert.equal(mapa.get(reserva), "aguardando");
    assert.equal(
      await scalar<number>(`SELECT COUNT(*) FROM contract_signatures WHERE contract_id=? AND status='assinado'`, [contrato]),
      1,
      "a prova da assinatura antiga continua preservada",
    );
    assert.equal(await scalar<number>(`SELECT COUNT(*) FROM contract_signatures WHERE contract_id=?`, [sub.novoId]), 0);

    // o filtro tambem enxerga o novo contrato como aguardando, nao como assinado
    const idsAguardando = await all<any>(
      `SELECT r.id FROM reservations r WHERE r.company_id = 1 AND ${contractSituationWhere("aguardando")}`,
    );
    assert.deepEqual(idsAguardando.map((x: any) => x.id), [reserva]);
    assert.equal(
      (await all<any>(`SELECT r.id FROM reservations r WHERE r.company_id = 1 AND ${contractSituationWhere("assinado")}`))
        .length,
      0,
    );
  });

  it("5. reservas antigas: contrato 'assinado' com signed_at e contrato 'encerrado' com assinatura registrada", async () => {
    const antigaAssinada = await novaReserva("Cliente Antigo 1");
    const c1 = await novoContrato(antigaAssinada, "assinado");
    await run(`UPDATE contracts SET signed_at='2025-05-01' WHERE id=?`, [c1]);

    const antigaEnviada = await novaReserva("Cliente Antigo 2");
    await novoContrato(antigaEnviada, "enviado");

    const encerradaComAssinatura = await novaReserva("Cliente Antigo 3");
    const c3 = await novoContrato(encerradaComAssinatura, "encerrado");
    await insert(
      `INSERT INTO contract_signatures
         (contract_id, customer_id, reservation_id, token_hash, status, signer_name, signed_at, company_id)
       VALUES (?, (SELECT customer_id FROM reservations WHERE id = ?), ?, 'hash-antigo-1', 'assinado', 'Cliente Antigo 3', '2024-08-10', 1)`,
      [c3, encerradaComAssinatura, encerradaComAssinatura],
    );

    // contrato cancelado (revogado) sem substituto nao vale como contrato vigente
    const soCancelado = await novaReserva("Cliente Antigo 4");
    await novoContrato(soCancelado, "cancelado");

    const mapa = await contractSituationsForReservations(
      [antigaAssinada, antigaEnviada, encerradaComAssinatura, soCancelado],
      1,
    );
    assert.equal(mapa.get(antigaAssinada), "assinado");
    assert.equal(mapa.get(antigaEnviada), "aguardando");
    assert.equal(mapa.get(encerradaComAssinatura), "assinado");
    assert.equal(mapa.get(soCancelado), "nao_gerado");
  });

  it("isola a situacao pela empresa do contexto", async () => {
    await run(`INSERT OR IGNORE INTO companies (id, name, active) VALUES (2, 'Empresa ZB', 1)`);
    const reserva = await novaReserva();
    await novoContrato(reserva, "assinado", 2);
    // contrato de outra empresa nao vale para a reserva da empresa 1
    const mapaEmpresa1 = await contractSituationsForReservations([reserva], 1);
    assert.equal(mapaEmpresa1.get(reserva), "nao_gerado");
    // e a empresa 2 nao enxerga reserva que nao e dela
    const mapaEmpresa2 = await contractSituationsForReservations([reserva], 2);
    assert.equal(mapaEmpresa2.get(reserva), "nao_gerado");

    const reservaEmpresa2 = await insert(
      `INSERT INTO reservations (number, customer_id, status, event_date, total_cents, company_id)
       VALUES ('ZB-001', (SELECT customer_id FROM reservations WHERE id = ?), 'confirmada', '2026-12-31', 50000, 2)`,
      [reserva],
    );
    await novoContrato(reservaEmpresa2, "assinado", 2);
    assert.equal((await contractSituationsForReservations([reservaEmpresa2], 2)).get(reservaEmpresa2), "assinado");
  });
});

describe("filtro por situacao do contrato", () => {
  beforeEach(cenarioBase);

  async function idsFiltrados(opts: {
    contrato?: string;
    status?: string;
    q?: string;
    periodo?: "futuras" | "passadas";
    limit?: number;
    offset?: number;
  }) {
    const where = ["r.company_id = ?"];
    const params: any[] = [1];
    if (opts.q) {
      where.push("(r.number LIKE ? OR c.name LIKE ?)");
      params.push(`%${opts.q}%`, `%${opts.q}%`);
    }
    if (opts.status) {
      where.push("r.status = ?");
      params.push(opts.status);
    }
    if (opts.periodo === "futuras") {
      where.push("r.event_date >= ?");
      params.push("2026-12-26");
    } else if (opts.periodo === "passadas") {
      where.push("r.event_date < ?");
      params.push("2026-12-26");
    }
    const situacao = contractSituationWhere(opts.contrato ?? "");
    if (situacao) where.push(situacao);
    const clause = `WHERE ${where.join(" AND ")}`;
    const total = await scalar<number>(
      `SELECT COUNT(*) FROM reservations r JOIN customers c ON c.id = r.customer_id ${clause}`,
      params,
    );
    const rows = await all<any>(
      `${RESERVATION_SELECT} ${clause} ORDER BY r.event_date DESC, r.id DESC LIMIT ? OFFSET ?`,
      [...params, opts.limit ?? 20, opts.offset ?? 0],
    );
    return { total, ids: rows.map((r: any) => r.id) };
  }

  it("6. filtra todos / sem contrato / aguardando / assinado e combina com busca, status e periodo", async () => {
    const sem = await novaReserva("Ana Sem", { status: "confirmada", event_date: "2027-01-10" });
    const aguardando = await novaReserva("Bruno Aguardando", { status: "confirmada", event_date: "2027-02-10" });
    await novoContrato(aguardando, "pendente");
    const assinada = await novaReserva("Carla Assinada", { status: "pre_reserva", event_date: "2027-03-10" });
    const cAss = await novoContrato(assinada, "pendente");
    const link = await gerarLink(cAss, 1);
    await assinar(link!.token, ENTRADA, CONTEXTO);

    // Todos
    assert.equal((await idsFiltrados({ contrato: "" })).total, 3);
    // Sem contrato gerado
    assert.deepEqual((await idsFiltrados({ contrato: "nao_gerado" })).ids, [sem]);
    // Aguardando assinatura
    assert.deepEqual((await idsFiltrados({ contrato: "aguardando" })).ids, [aguardando]);
    // Contrato assinado
    assert.deepEqual((await idsFiltrados({ contrato: "assinado" })).ids, [assinada]);
    // Combinado com status existente
    assert.deepEqual((await idsFiltrados({ contrato: "assinado", status: "pre_reserva" })).ids, [assinada]);
    assert.equal((await idsFiltrados({ contrato: "assinado", status: "confirmada" })).total, 0);
    // Combinado com busca por cliente
    assert.deepEqual((await idsFiltrados({ contrato: "aguardando", q: "Bruno" })).ids, [aguardando]);
    assert.equal((await idsFiltrados({ contrato: "aguardando", q: "Carla" })).total, 0);
    // Combinado com periodo existente
    assert.equal((await idsFiltrados({ contrato: "assinado", periodo: "futuras" })).total, 1);
    assert.equal((await idsFiltrados({ contrato: "assinado", periodo: "passadas" })).total, 0);
    // Situacao invalida nao filtra nada (mesmo comportamento de parametro vazio)
    assert.equal((await idsFiltrados({ contrato: "invalida" })).total, 3);
  });

  it("8. paginacao respeita o filtro: total, primeira e segunda pagina", async () => {
    const alvo: number[] = [];
    for (let i = 0; i < 25; i++) {
      const r = await novaReserva(`Cliente ${i}`);
      await novoContrato(r, "pendente");
      alvo.push(r);
    }
    const semContrato = await novaReserva("Sem Contrato");

    const pag1 = await idsFiltrados({ contrato: "aguardando", limit: 20, offset: 0 });
    const pag2 = await idsFiltrados({ contrato: "aguardando", limit: 20, offset: 20 });
    assert.equal(pag1.total, 25);
    assert.equal(pag1.ids.length, 20);
    assert.equal(pag2.ids.length, 5);
    assert.ok(!pag1.ids.includes(semContrato) && !pag2.ids.includes(semContrato));
    assert.equal(new Set([...pag1.ids, ...pag2.ids]).size, 25);
  });
});

describe("apresentacao e ligacao na tela Reservas", () => {
  it("7a. rotulos e cores seguem a identidade de status do sistema", () => {
    const porValor = Object.fromEntries(CONTRACT_SITUATION.map((s) => [s.value, s]));
    assert.equal(porValor.nao_gerado.label, "Contrato não gerado");
    assert.equal(porValor.nao_gerado.tone, "cinza");
    assert.equal(porValor.aguardando.label, "Aguardando assinatura");
    assert.equal(porValor.aguardando.tone, "ambar");
    assert.equal(porValor.assinado.label, "Contrato assinado");
    assert.equal(porValor.assinado.tone, "verde");
  });

  it("7b/8b. a tela exibe o badge no card, filtra por contrato e preserva o filtro na paginacao e nas abas", () => {
    const page = fs.readFileSync(path.join(ROOT, "src/app/(app)/reservas/page.tsx"), "utf8");
    assert.match(page, /<StatusBadge defs=\{CONTRACT_SITUATION\} value=\{situacaoPorReserva\.get\(r\.id\)[^>]*compact/);
    assert.match(page, /<select name="contrato"/);
    assert.match(page, /contractSituationsForReservations\(idsDaPagina, cid\)/);
    assert.match(page, /contractSituationWhere\(contrato\)/);
    assert.match(page, /name="contrato"[^>]*className="campo min-w-\[10rem\] basis-40 sm:w-auto"/);
    assert.ok(page.includes("...(contrato ? { contrato } : {})"), "abas e paginacao mantem o filtro");

    // badges ficam numa linha propria, horizontal, com largura total do cartao
    const list = fs.readFileSync(path.join(ROOT, "src/components/List.tsx"), "utf8");
    assert.match(list, /badges && \(\s*<div className="mb-1 flex flex-nowrap items-center gap-1\.5 overflow-x-auto">\{badges\}<\/div>\s*\)/);
    assert.ok(
      list.indexOf("{badges}") < list.indexOf("<p className=\"truncate text-sm font-bold text-tinta-900\">"),
      "os badges precisam vir antes (e fora) da linha do titulo",
    );
  });
});
