"use server";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { assertAdmin } from "@/lib/auth";
import { logAction } from "@/lib/audit";
import {
  alternarClausula,
  criarCategoriaContratual,
  definirCategoriasDoProduto,
  editarCategoriaContratual,
  excluirCategoriaContratual,
  excluirClausula,
  moverClausula,
  salvarClausula,
} from "@/lib/contract-clauses";

/**
 * Gerenciador de clausulas contratuais (Configuracoes > Modelos).
 *
 * Toda acao e exclusiva do administrador da empresa e roda SEMPRE no tenant da
 * sessao (as funcoes de lib recebem o companyId do contexto ou o resolvem pela
 * sessao). As mensagens voltam pela URL, no mesmo padrao das demais telas de
 * configuracao.
 */

function voltar(params: Record<string, string>): never {
  const qs = new URLSearchParams({ aba: "clausulas", ...params });
  redirect(`/configuracoes/clausulas?${qs.toString()}`);
}

/** Categorias marcadas nos checkboxes do formulario. */
function categoriasDoForm(fd: FormData): number[] {
  return fd
    .getAll("categorias")
    .map((v) => Number(v))
    .filter((n) => Number.isInteger(n) && n > 0);
}

export async function salvarClausulaAction(fd: FormData) {
  const user = await assertAdmin();
  const id = Number(fd.get("id")) || undefined;
  const r = await salvarClausula(
    {
      id,
      title: fd.get("title"),
      content: fd.get("content"),
      kind: fd.get("kind"),
      active: fd.has("active") ? 1 : undefined,
      sort_order: Number(fd.get("sort_order")) || 0,
      categoriaIds: categoriasDoForm(fd),
    },
    user.company_id,
  );
  if (!r.ok) voltar({ erro: r.erro });
  await logAction(
    user,
    id ? "editar" : "criar",
    "clausula",
    r.id,
    `${user.name} ${id ? "atualizou" : "criou"} a cláusula contratual "${String(fd.get("title") ?? "").trim()}"`,
  );
  revalidatePath("/configuracoes/clausulas");
  revalidatePath("/configuracoes");
  voltar({ ok: id ? "Cláusula atualizada." : "Cláusula criada." });
}

export async function alternarClausulaAction(fd: FormData) {
  const user = await assertAdmin();
  const id = Number(fd.get("id"));
  const ativo = String(fd.get("ativo")) === "1";
  const r = await alternarClausula(id, ativo, user.company_id);
  if (!r.ok) voltar({ erro: r.erro });
  await logAction(
    user,
    "editar",
    "clausula",
    id,
    `${user.name} ${ativo ? "ativou" : "desativou"} a cláusula contratual ${id}`,
  );
  revalidatePath("/configuracoes/clausulas");
  voltar({ ok: ativo ? "Cláusula ativada." : "Cláusula desativada." });
}

export async function moverClausulaAction(fd: FormData) {
  const user = await assertAdmin();
  const id = Number(fd.get("id"));
  const direcao = String(fd.get("direcao")) === "cima" ? "cima" : "baixo";
  const r = await moverClausula(id, direcao, user.company_id);
  if (!r.ok) voltar({ erro: r.erro });
  revalidatePath("/configuracoes/clausulas");
  voltar({ ok: "Ordem das cláusulas atualizada." });
}

export async function excluirClausulaAction(fd: FormData) {
  const user = await assertAdmin();
  const id = Number(fd.get("id"));
  const r = await excluirClausula(id, user.company_id);
  if (!r.ok) voltar({ erro: r.erro });
  await logAction(user, "excluir", "clausula", id, `${user.name} excluiu a cláusula contratual ${id}`);
  revalidatePath("/configuracoes/clausulas");
  voltar({
    ok: "Cláusula excluída. Os contratos já gerados mantêm o texto que foi aplicado na época.",
  });
}

/* ------------------------------------------------------------------ */
/* Categorias contratuais                                              */
/* ------------------------------------------------------------------ */

export async function criarCategoriaAction(fd: FormData) {
  const user = await assertAdmin();
  const r = await criarCategoriaContratual(fd.get("name"), user.company_id, fd.get("notes"));
  if (!r.ok) voltar({ erro: r.erro });
  await logAction(
    user,
    "criar",
    "categoria_contratual",
    r.id,
    `${user.name} criou a categoria contratual "${String(fd.get("name") ?? "").trim()}"`,
  );
  revalidatePath("/configuracoes/clausulas");
  voltar({ ok: "Categoria contratual criada." });
}

export async function editarCategoriaAction(fd: FormData) {
  const user = await assertAdmin();
  const id = Number(fd.get("id"));
  const r = await editarCategoriaContratual(id, fd.get("name"), user.company_id, fd.get("notes"));
  if (!r.ok) voltar({ erro: r.erro });
  await logAction(user, "editar", "categoria_contratual", id, `${user.name} atualizou a categoria contratual ${id}`);
  revalidatePath("/configuracoes/clausulas");
  voltar({ ok: "Categoria contratual atualizada." });
}

export async function excluirCategoriaAction(fd: FormData) {
  const user = await assertAdmin();
  const id = Number(fd.get("id"));
  const r = await excluirCategoriaContratual(id, user.company_id);
  if (!r.ok) voltar({ erro: r.erro });
  await logAction(user, "excluir", "categoria_contratual", id, `${user.name} excluiu a categoria contratual ${id}`);
  revalidatePath("/configuracoes/clausulas");
  voltar({ ok: "Categoria contratual excluída." });
}

/* ------------------------------------------------------------------ */
/* Produtos x categorias                                               */
/* ------------------------------------------------------------------ */

export async function salvarCategoriasDoProdutoAction(fd: FormData) {
  const user = await assertAdmin();
  const productId = Number(fd.get("product_id"));
  const r = await definirCategoriasDoProduto(productId, categoriasDoForm(fd), user.company_id);
  if (!r.ok) voltar({ erro: r.erro });
  await logAction(
    user,
    "editar",
    "produto",
    productId,
    `${user.name} atualizou as categorias contratuais do produto ${productId}`,
  );
  revalidatePath("/configuracoes/clausulas");
  voltar({ ok: "Categorias contratuais do produto atualizadas." });
}
