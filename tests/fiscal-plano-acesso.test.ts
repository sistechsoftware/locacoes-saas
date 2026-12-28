/**
 * CONTROLE DE ACESSO AO MÓDULO FISCAL (NFS-e) POR PLANO E LIBERAÇÃO MANUAL.
 *
 * Cenários:
 *  1. Matriz: fiscal incluído a partir do Profissional (Essencial não inclui).
 *  2. Essencial sem liberação: página, action e APIs bloqueadas.
 *  3. Essencial com liberação manual do Administrador Geral: liberado em
 *     página, action e APIs, mesmo sem trocar de plano.
 *  4. Revogação da liberação: volta a obedecer ao Essencial (bloqueado).
 *  5. Profissional e Empresarial: liberados.
 *  6. Isolamento: liberar uma empresa não libera outra do mesmo plano.
 */
import { describe, it, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import Module from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const carregarOriginal = (Module as any)._load;

let sessaoAtual = "";

(Module as any)._load = function (request: string) {
  if (request === "next/headers") {
    return {
      cookies: async () => ({
        get: (nome: string) => (nome === "limas_session" && sessaoAtual ? { value: sessaoAtual } : undefined),
        set: () => {},
        delete: () => {},
      }),
      headers: async () => new Map(),
    };
  }
  if (request === "next/navigation") {
    return {
      redirect: (url: string) => {
        throw new Error("NEXT_REDIRECT:" + url);
      },
      notFound: () => {
        throw new Error("NEXT_NOT_FOUND");
      },
      useRouter: () => ({ push() {}, replace() {}, prefetch() {} }),
      usePathname: () => "/",
      useSearchParams: () => new URLSearchParams(),
    };
  }
  if (request === "next/cache") return { revalidatePath: () => {}, revalidateTag: () => {} };
  if (request === "next/link" || request === "next/form" || request === "next/image") {
    return { __esModule: true, default: (p: any) => p?.children ?? null, Link: (p: any) => p?.children ?? null };
  }
  if (request === "server-only") return {};
  return carregarOriginal.apply(this, arguments as any);
};

const carregar = (rel: string) => import(pathToFileURL(path.resolve(ROOT, rel)).href);

const FUTURO = new Date(Date.now() + 864e5).toISOString();
const HOJE = new Date(Date.now() - 3 * 3600000).toISOString().slice(0, 10);

const SESSAO = {
  donoEss: "sess-fiscal-dono-ess",
  donoEss2: "sess-fiscal-dono-ess2",
  donoProf: "sess-fiscal-dono-prof",
  donoEmp: "sess-fiscal-dono-emp",
  plat: "sess-fiscal-plat",
};

let db: typeof import("../src/lib/db.ts");
let gate: typeof import("../src/lib/assinatura-gate.ts");
let planos: typeof import("../src/lib/planos.ts");
let auth: typeof import("../src/lib/auth.ts");
let saasActions: typeof import("../src/app/(saas)/saas/actions.ts");

const ehRedirect = (e: any, url?: string) =>
  String(e?.message ?? "").startsWith("NEXT_REDIRECT:") && (!url || e.message === "NEXT_REDIRECT:" + url);

async function erroDe(fn: () => Promise<unknown>): Promise<any | null> {
  try {
    await fn();
    return null;
  } catch (e) {
    return e;
  }
}

before(async () => {
  const { createTestDb } = await import("./helpers/d1.ts");
  createTestDb();
  db = await import("../src/lib/db.ts");
  db.resetCompanyCache();

  await db.run(
    `INSERT INTO companies (id, name, active, email) VALUES
      (201, 'Fiscal Essencial A', 1, 'fess-a@teste'),
      (202, 'Fiscal Essencial B', 1, 'fess-b@teste'),
      (203, 'Fiscal Profissional', 1, 'fprof@teste'),
      (204, 'Fiscal Empresarial', 1, 'femp@teste')`,
  );
  const planId = async (slug: string) =>
    (await db.scalar<number>(`SELECT id FROM plans WHERE slug = ?`, [slug]))!;
  for (const [empresa, slug] of [
    [201, "essencial"],
    [202, "essencial"],
    [203, "profissional"],
    [204, "empresarial"],
  ] as const) {
    await db.run(
      `INSERT INTO subscriptions (company_id, plan_id, status, trial_ends_at, current_period_start, current_period_end)
       VALUES (?,?, 'active', ?, ?, ?)`,
      [empresa, await planId(slug), FUTURO.slice(0, 10), HOJE, FUTURO.slice(0, 10)],
    );
  }

  await db.run(
    `INSERT INTO users (id, name, username, password_hash, role, company_id, active, platform_admin) VALUES
      (201, 'Dono Ess A', 'fiscal-ess-a', 'x', 'owner', 201, 1, 0),
      (202, 'Dono Ess B', 'fiscal-ess-b', 'x', 'owner', 202, 1, 0),
      (203, 'Dono Prof',  'fiscal-prof',  'x', 'owner', 203, 1, 0),
      (204, 'Dono Emp',   'fiscal-emp',   'x', 'owner', 204, 1, 0),
      (205, 'Plataforma', 'fiscal-plat',  'x', 'owner', 201, 1, 1)`,
  );
  for (const [id, sessao] of [
    [201, SESSAO.donoEss],
    [202, SESSAO.donoEss2],
    [203, SESSAO.donoProf],
    [204, SESSAO.donoEmp],
    [205, SESSAO.plat],
  ] as const) {
    await db.run(`INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, ?)`, [sessao, id, FUTURO]);
  }

  planos = await import("../src/lib/planos.ts");
  gate = await import("../src/lib/assinatura-gate.ts");
  auth = await import("../src/lib/auth.ts");
  saasActions = await carregar("src/app/(saas)/saas/actions.ts");
});

beforeEach(() => {
  gate.resetCacheGateAssinatura();
  sessaoAtual = SESSAO.donoEss;
});

describe("1) matriz comercial do recurso fiscal", () => {
  it("Essencial não inclui; Profissional e Empresarial incluem", () => {
    assert.equal(planos.planoInclui("essencial", "fiscal"), false);
    assert.equal(planos.planoInclui("profissional", "fiscal"), true);
    assert.equal(planos.planoInclui("empresarial", "fiscal"), true);
    assert.equal(planos.planoMinimoPara("fiscal"), "profissional");
    assert.equal(planos.RECURSOS.fiscal.fundamental, false);
  });

  it("caminho e API do módulo fiscal são mapeados ao recurso", () => {
    assert.equal(planos.recursoDoCaminho("/fiscal"), "fiscal");
    assert.equal(planos.recursoDoCaminho("/fiscal/?aba=notas"), "fiscal");
    assert.equal(planos.recursoDaApi("/api/fiscal/reservas"), "fiscal");
    assert.equal(planos.recursoDaApi("/api/fiscal/documento/abc"), "fiscal");
    assert.equal(planos.visivelParaPlano("/fiscal", "essencial"), false);
    assert.equal(planos.visivelParaPlano("/fiscal", "profissional"), true);
    assert.equal(
      planos.visivelParaPlano("/fiscal", "essencial", { extras: ["fiscal"], bloqueados: [] }),
      true,
    );
  });
});

describe("2) Essencial sem liberação manual", () => {
  it("página redireciona para /plano-restrito?recurso=fiscal", async () => {
    const e = await erroDe(() => auth.requireModule("fiscal"));
    assert.ok(ehRedirect(e, "/plano-restrito?recurso=fiscal"), String(e?.message));
  });

  it("action lança RecursoNaoContratadoError antes de gravar", async () => {
    const actions = await carregar("src/app/(app)/fiscal/actions.ts");
    const fd = new FormData();
    const e1 = await erroDe(() => auth.requireModuleEdit("fiscal"));
    assert.equal(e1?.name, "RecursoNaoContratadoError");
    const e2 = await erroDe(() => actions.emitirNfseAction(fd));
    assert.equal(e2?.name, "RecursoNaoContratadoError");
    const e3 = await erroDe(() => actions.salvarConfiguracaoFiscalAction(fd));
    assert.equal(e3?.name, "RecursoNaoContratadoError");
  });

  it("APIs do módulo respondem 403 recurso_nao_contratado", async () => {
    const busca = await carregar("src/app/api/fiscal/reservas/route.ts");
    const r1 = await busca.GET(new Request("http://localhost/api/fiscal/reservas?q=x"));
    assert.equal(r1.status, 403);
    assert.equal((await r1.json()).code, "recurso_nao_contratado");

    const prefill = await carregar("src/app/api/fiscal/reservas/[id]/route.ts");
    const r2 = await prefill.GET(new Request("http://localhost/api/fiscal/reservas/1"), {
      params: Promise.resolve({ id: "1" }),
    });
    assert.equal(r2.status, 403);
    assert.equal((await r2.json()).code, "recurso_nao_contratado");

    const doc = await carregar("src/app/api/fiscal/documento/[fileId]/route.ts");
    const r3 = await doc.GET(new Request("http://localhost/api/fiscal/documento/abc"), {
      params: Promise.resolve({ fileId: "abc" }),
    });
    assert.equal(r3.status, 403);
    assert.equal((await r3.json()).code, "recurso_nao_contratado");
  });
});

describe("3) Essencial com liberação manual do Administrador Geral", () => {
  it("liberar fiscal para 201 abre página, action e APIs sem mudar o plano", async () => {
    const antes = (await db.one<any>(`SELECT * FROM subscriptions WHERE company_id = 201`))!;
    sessaoAtual = SESSAO.plat;
    const r = await saasActions.salvarRecursosEmpresaAction(
      201,
      [{ recurso: "fiscal", efeito: "liberar" }],
      "liberação manual do módulo fiscal",
    );
    assert.equal(r.ok, true, r.mensagem);

    gate.resetCacheGateAssinatura();
    sessaoAtual = SESSAO.donoEss;
    assert.ok(await auth.requireModule("fiscal"), "página fiscal liberada");
    assert.ok(await auth.requireModuleEdit("fiscal"), "action fiscal liberada");

    const busca = await carregar("src/app/api/fiscal/reservas/route.ts");
    const resp = await busca.GET(new Request("http://localhost/api/fiscal/reservas?q=x"));
    assert.notEqual(resp.status, 403, "API fiscal não pode responder 403 com liberação manual");
    assert.equal(resp.status, 200);

    const actions = await carregar("src/app/(app)/fiscal/actions.ts");
    const e = await erroDe(() => actions.emitirNfseAction(new FormData()));
    assert.notEqual(e?.name, "RecursoNaoContratadoError", "action não é barrada pelo plano");

    const depois = (await db.one<any>(`SELECT * FROM subscriptions WHERE company_id = 201`))!;
    assert.equal(depois.plan_id, antes.plan_id, "plano contratado não muda");
  });

  it("outra empresa do mesmo plano (Essencial) continua bloqueada", async () => {
    sessaoAtual = SESSAO.donoEss2;
    const e = await erroDe(() => auth.requireModule("fiscal"));
    assert.ok(ehRedirect(e, "/plano-restrito?recurso=fiscal"));
    const busca = await carregar("src/app/api/fiscal/reservas/route.ts");
    const resp = await busca.GET(new Request("http://localhost/api/fiscal/reservas?q=x"));
    assert.equal(resp.status, 403);
  });
});

describe("4) Revogação da liberação manual", () => {
  it("remover a liberação bloqueia página, action e APIs novamente", async () => {
    sessaoAtual = SESSAO.plat;
    const r = await saasActions.salvarRecursosEmpresaAction(201, [{ recurso: "fiscal", efeito: "auto" }], "fim da liberação");
    assert.equal(r.ok, true, r.mensagem);

    gate.resetCacheGateAssinatura();
    sessaoAtual = SESSAO.donoEss;
    const ep = await erroDe(() => auth.requireModule("fiscal"));
    assert.ok(ehRedirect(ep, "/plano-restrito?recurso=fiscal"));
    const ea = await erroDe(() => auth.requireModuleEdit("fiscal"));
    assert.equal(ea?.name, "RecursoNaoContratadoError");
    const busca = await carregar("src/app/api/fiscal/reservas/route.ts");
    const resp = await busca.GET(new Request("http://localhost/api/fiscal/reservas?q=x"));
    assert.equal(resp.status, 403);
    assert.equal((await resp.json()).code, "recurso_nao_contratado");
  });
});

describe("5) Profissional e Empresarial", () => {
  for (const [rotulo, sessao] of [
    ["Profissional", SESSAO.donoProf],
    ["Empresarial", SESSAO.donoEmp],
  ] as const) {
    it(`${rotulo}: página, action e APIs liberados`, async () => {
      sessaoAtual = sessao;
      assert.ok(await auth.requireModule("fiscal"));
      assert.ok(await auth.requireModuleEdit("fiscal"));
      const busca = await carregar("src/app/api/fiscal/reservas/route.ts");
      const resp = await busca.GET(new Request("http://localhost/api/fiscal/reservas?q=x"));
      assert.equal(resp.status, 200);
      assert.ok(!("code" in (await resp.json())));
    });
  }
});
