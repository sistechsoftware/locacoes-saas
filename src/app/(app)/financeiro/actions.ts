"use server";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { all, insert, one, run, scalar } from "@/lib/db";
import { assertAdmin, PermissionError, requireModuleEdit } from "@/lib/auth";
import { logAction } from "@/lib/audit";
import { money, parseMoney, today, valorValido } from "@/lib/format";
import {
  criarEntradaManual,
  criarSaidaManual,
  editarEntradaManual,
  editarSaidaManual,
  excluirEntradaManual,
  excluirSaidaManual,
} from "@/lib/lancamentos";
import { estornarPagamento } from "@/lib/estornos";

/** Volta para a aba certa mantendo o periodo que o usuario estava vendo. */
function destino(fd: FormData, extra: Record<string, string>): string {
  const params = new URLSearchParams({ aba: String(fd.get("aba") ?? "saidas") });
  /* de/ate mantêm o período que a pessoa estava vendo; conta/tipo/cat/q
     mantêm o extrato aberto depois de editar, excluir ou estornar. */
  for (const k of ["de", "ate", "conta", "tipo", "cat", "q"]) {
    const v = String(fd.get(k) ?? "");
    if (v) params.set(k, v);
  }
  for (const [k, v] of Object.entries(extra)) if (v) params.set(k, v);
  return `/financeiro?${params}`;
}

/** Lê os campos comuns dos formulários de lançamento manual. */
function lerMovimento(fd: FormData) {
  return {
    // "descricao" é o nome novo; "notes" cobre o formulário antigo de entrada
    descricao: String(fd.get("descricao") ?? fd.get("notes") ?? fd.get("description") ?? ""),
    valorCents: parseMoney(String(fd.get("amount") ?? "")),
    data: String(fd.get("date") ?? fd.get("paid_at") ?? "") || today(),
    contaId: Number(fd.get("account_id")) || null,
    categoria: String(fd.get("category") ?? "").trim(),
    observacao: String(fd.get("observacao") ?? ""),
    method: String(fd.get("method") ?? "pix"),
    // só viaja quando o formulário tem o campo: os formulários de correção
    // não pedem reserva, e mandar null apagaria o vínculo existente
    reservationId: fd.has("reservation_id") ? Number(fd.get("reservation_id")) || null : undefined,
  };
}

/**
 * Lança uma saída (despesa avulsa do financeiro).
 *
 * O caminho de erro é tão importante quanto o de sucesso: um valor que o
 * sistema não consegue ler não pode voltar calado e parecer salvo. Agora
 * nenhuma saída termina em silêncio — ou grava e confirma, ou diz o que houve.
 *
 * A conta escolhida é validada contra a empresa da sessão (conta de outro
 * tenant é recusada) e a saída é gravada no MESMO livro `expenses` de sempre.
 */
export async function addExpense(fd: FormData) {
  const { user } = await requireModuleEdit("financeiro");
  const bruto = String(fd.get("amount") ?? "");
  if (!valorValido(bruto)) {
    redirect(destino(fd, { erro: `Nao consegui ler o valor "${bruto.trim()}". Use por exemplo 1.234,56 ou 1234,56.` }));
  }

  const mov = lerMovimento(fd);
  const r = await criarSaidaManual({ ...mov, categoria: mov.categoria || "Outros", userId: user.id, companyId: user.company_id });
  if (r.erro || !r.id) {
    redirect(destino(fd, { erro: r.erro ?? "A saída não foi gravada. Nada foi lançado; tente novamente." }));
  }

  await logAction(user, "criar", "despesa", r.id, `${user.name} lancou despesa de ${money(mov.valorCents)}`);
  revalidatePath("/financeiro");

  // a listagem filtra por periodo: avisar que a saida ficou fora do filtro
  // evita a impressao de que ela nao foi salva
  const de = String(fd.get("de") ?? "");
  const ate = String(fd.get("ate") ?? "");
  const foraDoPeriodo = de && ate && (mov.data < de || mov.data > ate);
  redirect(
    destino(fd, {
      ok: foraDoPeriodo
        ? `Saída de ${money(mov.valorCents)} lançada em ${mov.data.split("-").reverse().join("/")}. Ela está fora do período filtrado, por isso não aparece na lista abaixo.`
        : `Saída de ${money(mov.valorCents)} lançada.`,
    }),
  );
}

/**
 * Remove uma saída registrada por engano.
 *
 * A exclusão é transacional com o recálculo da parcela vinculada (quando a
 * saída é a baixa de uma conta a pagar): a parcela volta a ficar em aberto no
 * mesmo instante em que o dinheiro sai do extrato. Estorno (linha negativa)
 * não é excluído — é histórico.
 */
export async function deleteExpense(fd: FormData) {
  const user = await assertAdmin();
  const id = Number(fd.get("id"));
  const erro = await excluirSaidaManual(id, user.company_id);
  if (erro) redirect(destino(fd, { erro }));
  await logAction(user, "excluir", "despesa", id, `${user.name} removeu a despesa #${id}`);
  revalidatePath("/financeiro");
  redirect(destino(fd, { ok: "Saída excluída. As parcelas vinculadas voltaram à situação correta." }));
}

/**
 * Lança uma ENTRADA independente de locação, adiantamento ou parcela.
 *
 * Aporte de capital, empréstimo recebido, venda de bem, receita extraordinária:
 * é uma linha em `payments` sem reserva, frete ou entrada vinculada, com
 * categoria própria. O saldo da conta escolhida sobe automaticamente, porque
 * saldo é sempre a soma dos lançamentos.
 */
export async function addIncome(fd: FormData) {
  const { user } = await requireModuleEdit("financeiro");
  const bruto = String(fd.get("amount") ?? "");
  if (!valorValido(bruto)) {
    redirect(destino(fd, { erro: `Nao consegui ler o valor "${bruto.trim()}". Use por exemplo 1.234,56 ou 1234,56.` }));
  }

  const mov = lerMovimento(fd);
  const r = await criarEntradaManual({
    ...mov,
    categoria: mov.categoria || "Outras entradas",
    userId: user.id,
    companyId: user.company_id,
  });
  if (r.erro || !r.id) {
    redirect(destino(fd, { erro: r.erro ?? "A entrada não foi gravada. Nada foi lançado; tente novamente." }));
  }

  await logAction(user, "criar", "pagamento", r.id, `${user.name} lancou entrada de ${money(mov.valorCents)}`);
  revalidatePath("/financeiro");

  const de = String(fd.get("de") ?? "");
  const ate = String(fd.get("ate") ?? "");
  const foraDoPeriodo = de && ate && (mov.data < de || mov.data > ate);
  redirect(
    destino(fd, {
      ok: foraDoPeriodo
        ? `Entrada de ${money(mov.valorCents)} lançada em ${mov.data.split("-").reverse().join("/")}. Ela está fora do período filtrado, por isso não aparece na lista abaixo.`
        : `Entrada de ${money(mov.valorCents)} lançada.`,
    }),
  );
}

/**
 * Corrige descrição, valor, data, conta, categoria ou forma de uma entrada
 * manual. Lançamento com origem em reserva, frete, parcela, transferência ou
 * estorno é recusado pela regra de origem (lancamentos.ts), com a mensagem do
 * módulo certo — nunca é reescrito por baixo do panos.
 */
export async function editarEntrada(fd: FormData) {
  const { user } = await requireModuleEdit("financeiro");
  const id = Number(fd.get("id"));
  const bruto = String(fd.get("amount") ?? "");
  if (!valorValido(bruto)) {
    redirect(destino(fd, { erro: `Nao consegui ler o valor "${bruto.trim()}".` }));
  }

  const mov = lerMovimento(fd);
  const erro = await editarEntradaManual(id, user.company_id, {
    ...mov,
    categoria: mov.categoria || "Outras entradas",
    userId: user.id,
    companyId: user.company_id,
  });
  if (erro) redirect(destino(fd, { erro }));

  await logAction(user, "editar", "pagamento", id, `${user.name} corrigiu a entrada de ${money(mov.valorCents)}`);
  revalidatePath("/financeiro");
  redirect(destino(fd, { ok: `Entrada atualizada para ${money(mov.valorCents)}.` }));
}

/** Corrige uma saída. Valor/data novos refletem no saldo e no extrato na hora. */
export async function editarSaida(fd: FormData) {
  const { user } = await requireModuleEdit("financeiro");
  const id = Number(fd.get("id"));
  const bruto = String(fd.get("amount") ?? "");
  if (!valorValido(bruto)) {
    redirect(destino(fd, { erro: `Nao consegui ler o valor "${bruto.trim()}".` }));
  }

  const mov = lerMovimento(fd);
  const erro = await editarSaidaManual(id, user.company_id, {
    ...mov,
    categoria: mov.categoria || "Outros",
    userId: user.id,
    companyId: user.company_id,
  });
  if (erro) redirect(destino(fd, { erro }));

  await logAction(user, "editar", "despesa", id, `${user.name} corrigiu a saída para ${money(mov.valorCents)}`);
  revalidatePath("/financeiro");
  redirect(destino(fd, { ok: `Saída atualizada para ${money(mov.valorCents)}.` }));
}

/** Exclui uma entrada independente (lançada por engano). */
export async function excluirEntrada(fd: FormData) {
  const user = await assertAdmin();
  const id = Number(fd.get("id"));
  const r = await excluirEntradaManual(id, user.company_id);
  // lado de transferência tem fluxo próprio: mantém o contrato histórico
  if ("erro" in r && r.codigo === "transferencia") throw new PermissionError(r.erro);
  if ("erro" in r) redirect(destino(fd, { erro: r.erro }));

  await logAction(user, "excluir", "pagamento", id, `${user.name} removeu a entrada de ${money(r.valorCents)}`);
  revalidatePath("/financeiro");
  redirect(destino(fd, { ok: "Entrada excluída. O saldo da conta foi atualizado." }));
}

/**
 * Estorna (devolve) um recebimento, preservando o original no histórico.
 *
 * Usa o MESMO fluxo da tela da reserva (@/lib/estornos): linha negativa ligada
 * ao recebimento, trava de estorno duplicado no banco e status da parcela
 * recalculado no mesmo batch.
 */
export async function estornarEntrada(fd: FormData) {
  const user = await assertAdmin();
  const paymentId = Number(fd.get("payment_id"));
  const r = await estornarPagamento({ paymentId, companyId: user.company_id, userId: user.id });
  if ("erro" in r && r.codigo === "transferencia") throw new PermissionError(r.erro);
  if ("erro" in r) redirect(destino(fd, { erro: r.erro }));

  await logAction(
    user,
    "estorno",
    "financeiro",
    r.reservationId ?? paymentId,
    `${user.name} estornou um recebimento de ${money(r.valorCents)}`,
  );
  revalidatePath("/financeiro");
  redirect(destino(fd, { ok: `Estorno de ${money(r.valorCents)} registrado. O recebimento original continua no histórico.` }));
}

/* ------------------------------------------------------------------ */
/* Finalidades das saidas                                              */
/* ------------------------------------------------------------------ */

/**
 * Cria uma finalidade nova.
 *
 * O catalogo nao tem vinculo com os lancamentos: expenses.category guarda o
 * texto escolhido no dia, entao mexer aqui nunca altera uma saida antiga.
 */
export async function createPurpose(fd: FormData) {
  const user = await assertAdmin();
  const nome = String(fd.get("name") ?? "").replace(/\s+/g, " ").trim().slice(0, 60);
  // O catálogo serve às duas direções desde a 0057: a categoria de ENTRADA é
  // criada aqui mesmo, sem tabela nova. Vazio/estranho cai em 'saida' — o
  // comportamento de sempre.
  const direction = String(fd.get("direction") ?? "saida") === "entrada" ? "entrada" : "saida";

  if (!nome) redirect(destino(fd, { erro: "Informe o nome da finalidade." }));

  // Finalidades são POR EMPRESA (expense_purposes.company_id) e, agora, por direção.
  const existente = await one<any>(
    `SELECT id, name, active FROM expense_purposes
      WHERE lower(name) = lower(?) AND company_id = ? AND direction = ?`,
    [nome, user.company_id, direction],
  );
  if (existente) {
    // ja existia desativada: reativar e melhor que recusar, que e o que a
    // pessoa esta querendo fazer de fato
    if (!existente.active) {
      await run(`UPDATE expense_purposes SET active = 1, updated_at = datetime('now','localtime') WHERE id = ?`, [
        existente.id,
      ]);
      await logAction(user, "editar", "configuracao", existente.id, `${user.name} reativou a finalidade "${existente.name}"`);
      revalidatePath("/financeiro");
      redirect(destino(fd, { nova: existente.name, ok: `Finalidade "${existente.name}" reativada.` }));
    }
    redirect(destino(fd, { erro: `A finalidade "${existente.name}" ja existe.`, nova: existente.name }));
  }

  const id = await insert(`INSERT INTO expense_purposes (name, created_by, company_id, direction) VALUES (?,?,?,?)`, [
    nome,
    user.id,
    user.company_id,
    direction,
  ]);
  await logAction(user, "criar", "configuracao", id, `${user.name} criou a finalidade de saida "${nome}"`);
  revalidatePath("/financeiro");
  revalidatePath("/configuracoes");
  redirect(destino(fd, { nova: nome, ok: `Finalidade "${nome}" criada e ja selecionada.` }));
}

/** Liga e desliga a finalidade sem tocar em lancamento nenhum. */
export async function togglePurpose(fd: FormData) {
  const user = await assertAdmin();
  const id = Number(fd.get("id"));
  const p = await one<any>(`SELECT * FROM expense_purposes WHERE id = ? AND company_id = ?`, [id, user.company_id]);
  if (!p) return;
  const novo = p.active ? 0 : 1;
  await run(`UPDATE expense_purposes SET active = ?, updated_at = datetime('now','localtime') WHERE id = ? AND company_id = ?`, [novo, id, user.company_id]);
  await logAction(
    user,
    "editar",
    "configuracao",
    id,
    `${user.name} ${novo ? "reativou" : "desativou"} a finalidade "${p.name}"`,
  );
  revalidatePath("/financeiro");
  revalidatePath("/configuracoes");
}

/**
 * Renomeia a finalidade.
 *
 * As saidas ja lancadas continuam com o texto antigo, de proposito: mudar o
 * nome do catalogo nao pode reescrever o que foi registrado no passado.
 */
export async function renamePurpose(fd: FormData) {
  const user = await assertAdmin();
  const id = Number(fd.get("id"));
  const nome = String(fd.get("name") ?? "").replace(/\s+/g, " ").trim().slice(0, 60);
  const p = await one<any>(`SELECT * FROM expense_purposes WHERE id = ? AND company_id = ?`, [id, user.company_id]);
  if (!p || !nome || nome === p.name) return;

  const conflito = await one<any>(
    `SELECT id FROM expense_purposes WHERE lower(name) = lower(?) AND id <> ? AND company_id = ?`,
    [nome, id, user.company_id],
  );
  if (conflito) {
    redirect(`/configuracoes?aba=finalidades&erro=${encodeURIComponent(`Ja existe a finalidade "${nome}".`)}`);
  }

  await run(`UPDATE expense_purposes SET name = ?, updated_at = datetime('now','localtime') WHERE id = ? AND company_id = ?`, [nome, id, user.company_id]);
  await logAction(user, "editar", "configuracao", id, `${user.name} renomeou a finalidade "${p.name}" para "${nome}"`);
  revalidatePath("/financeiro");
  revalidatePath("/configuracoes");
}

/** Finalidades para escolher, mais as usadas no historico que sairam do catalogo. */
export async function finalidadesDisponiveis(selecionada?: string): Promise<string[]> {
  const { user } = await requireModuleEdit("financeiro");
  // somente SAÍDA: as categorias de entrada têm catálogo próprio na aba
  // Nova entrada e não podem aparecer no formulário de despesa
  const ativas = await all<{ name: string }>(
    `SELECT name FROM expense_purposes
      WHERE active = 1 AND company_id = ? AND direction = 'saida'
      ORDER BY name COLLATE NOCASE`,
    [user.company_id],
  );
  const nomes = ativas.map((p) => p.name);
  if (selecionada && !nomes.some((n) => n.toLowerCase() === selecionada.toLowerCase())) nomes.unshift(selecionada);
  return nomes;
}

export async function todasFinalidades() {
  const { user } = await requireModuleEdit("financeiro");
  // Configurações › Finalidades continua sendo a tela das saídas: as
  // categorias de entrada são gerenciadas no próprio Financeiro.
  return await all<any>(
    `SELECT p.*, (SELECT COUNT(*) FROM expenses e WHERE lower(e.category) = lower(p.name) AND e.company_id = p.company_id) AS usos
       FROM expense_purposes p
      WHERE p.company_id = ? AND p.direction = 'saida'
      ORDER BY p.active DESC, p.name COLLATE NOCASE`,
    [user.company_id],
  );
}
