import "server-only";
import { all, insert, one, run } from "./db";
import { tenantCompanyId } from "./tenant";
import { clausulaUsaHtml, esc, htmlParaTextoSimples, itensParaHtml, sanitizeContractHtml } from "./contract-html";
import { money } from "./format";

/**
 * Contrato inteligente: classificacao contratual dos produtos, gerenciador de
 * clausulas e valores de reposicao aplicaveis.
 *
 * REGRA CENTRAL: nada aqui conhece "mesa", "cadeira" ou "pula-pula". As
 * categorias, os textos das clausulas, a ordem e a associacao com produtos sao
 * CADASTRO da empresa (tabelas da migration 0056). O motor so cruza:
 *
 *   reserva -> itens -> componentes fisicos dos kits -> categorias contratuais
 *           -> clausulas ativas (gerais + condicionais das categorias)
 *
 * Assim uma empresa pode criar uma categoria nova, associar produtos e
 * clausulas, e o contrato passa a considera-las sem alterar o codigo-fonte.
 *
 * O que e "contratado" sai do RETRATO da reserva (reservation_item_components),
 * nunca do cadastro atual do kit: mudar a receita de um kit depois nao reescreve
 * contratos antigos.
 */

/* ------------------------------------------------------------------ */
/* Escopo de empresa                                                   */
/* ------------------------------------------------------------------ */

async function empresa(companyId?: number): Promise<number> {
  return companyId !== undefined ? companyId : await tenantCompanyId();
}

/* ------------------------------------------------------------------ */
/* Categorias contratuais                                              */
/* ------------------------------------------------------------------ */

export type CategoriaContratual = {
  id: number;
  name: string;
  notes: string | null;
  /** Quantos produtos e clausulas usam a categoria (para impedir exclusao). */
  produtos: number;
  clausulas: number;
};

export async function categoriasContratuais(companyId?: number): Promise<CategoriaContratual[]> {
  const cid = await empresa(companyId);
  return await all<CategoriaContratual>(
    `SELECT c.id, c.name, c.notes,
            (SELECT COUNT(*) FROM product_contract_categories p
              WHERE p.contract_category_id = c.id AND p.company_id = c.company_id) AS produtos,
            (SELECT COUNT(*) FROM contract_clause_categories l
              WHERE l.contract_category_id = c.id AND l.company_id = c.company_id) AS clausulas
       FROM contract_categories c
      WHERE c.company_id = ?
      ORDER BY c.name COLLATE NOCASE`,
    [cid],
  );
}

export async function categoriaContratualPorId(id: number, companyId?: number) {
  const cid = await empresa(companyId);
  return await one<{ id: number; name: string; notes: string | null; company_id: number }>(
    `SELECT id, name, notes, company_id FROM contract_categories WHERE id = ? AND company_id = ?`,
    [id, cid],
  );
}

export type ResultadoCategoria = { ok: true; id: number } | { ok: false; erro: string };

/** Normaliza o nome da categoria (sem espacos sobrando, tamanho util). */
export function nomeCategoriaValido(nome: unknown): string | null {
  const n = String(nome ?? "").trim().replace(/\s+/g, " ");
  if (n.length < 2 || n.length > 60) return null;
  return n;
}

export async function criarCategoriaContratual(
  nome: unknown,
  companyId?: number,
  notes?: unknown,
): Promise<ResultadoCategoria> {
  const cid = await empresa(companyId);
  const name = nomeCategoriaValido(nome);
  if (!name) return { ok: false, erro: "Informe um nome de categoria entre 2 e 60 caracteres." };
  const repetida = await one(
    `SELECT id FROM contract_categories WHERE company_id = ? AND name = ? COLLATE NOCASE`,
    [cid, name],
  );
  if (repetida) return { ok: false, erro: `A categoria "${name}" já existe nesta empresa.` };
  const id = await insert(`INSERT INTO contract_categories (company_id, name, notes) VALUES (?,?,?)`, [
    cid,
    name,
    String(notes ?? "").trim() || null,
  ]);
  return { ok: true, id };
}

export async function editarCategoriaContratual(
  id: number,
  nome: unknown,
  companyId?: number,
  notes?: unknown,
): Promise<ResultadoCategoria> {
  const cid = await empresa(companyId);
  const atual = await categoriaContratualPorId(id, cid);
  if (!atual) return { ok: false, erro: "Categoria contratual não encontrada." };
  const name = nomeCategoriaValido(nome);
  if (!name) return { ok: false, erro: "Informe um nome de categoria entre 2 e 60 caracteres." };
  const repetida = await one(
    `SELECT id FROM contract_categories WHERE company_id = ? AND name = ? COLLATE NOCASE AND id <> ?`,
    [cid, name, id],
  );
  if (repetida) return { ok: false, erro: `A categoria "${name}" já existe nesta empresa.` };
  await run(
    `UPDATE contract_categories SET name = ?, notes = ?, updated_at = datetime('now','localtime')
      WHERE id = ? AND company_id = ?`,
    [name, String(notes ?? atual.notes ?? "").trim() || null, id, cid],
  );
  return { ok: true, id };
}

/**
 * Exclui a categoria SOMENTE quando nao ha produtos nem clausulas vinculados.
 * O usuario precisa desfazer os vinculos primeiro — exclusao silenciosa nunca.
 */
export async function excluirCategoriaContratual(id: number, companyId?: number): Promise<ResultadoCategoria> {
  const cid = await empresa(companyId);
  const cat = await categoriaContratualPorId(id, cid);
  if (!cat) return { ok: false, erro: "Categoria contratual não encontrada." };
  const [produtos, clausulas] = await Promise.all([
    one<{ n: number }>(
      `SELECT COUNT(*) AS n FROM product_contract_categories WHERE contract_category_id = ? AND company_id = ?`,
      [id, cid],
    ),
    one<{ n: number }>(
      `SELECT COUNT(*) AS n FROM contract_clause_categories WHERE contract_category_id = ? AND company_id = ?`,
      [id, cid],
    ),
  ]);
  if ((produtos?.n ?? 0) > 0 || (clausulas?.n ?? 0) > 0) {
    return {
      ok: false,
      erro: `Não é possível excluir "${cat.name}": ${produtos?.n ?? 0} produto(s) e ${
        clausulas?.n ?? 0
      } cláusula(s) estão vinculados. Desfaça os vínculos antes.`,
    };
  }
  await run(`DELETE FROM contract_categories WHERE id = ? AND company_id = ?`, [id, cid]);
  return { ok: true, id };
}

/* ------------------------------------------------------------------ */
/* Clausulas                                                           */
/* ------------------------------------------------------------------ */

export type TipoClausula = "geral" | "condicional";

export type Clausula = {
  id: number;
  title: string;
  content: string;
  kind: TipoClausula;
  sort_order: number;
  active: number;
  categoriaIds: number[];
  categorias: string[];
};

export async function clausulasContratuais(companyId?: number): Promise<Clausula[]> {
  const cid = await empresa(companyId);
  const [linhas, vinculos] = await Promise.all([
    all<any>(
      `SELECT id, title, content, kind, sort_order, active FROM contract_clauses
        WHERE company_id = ? ORDER BY sort_order, id`,
      [cid],
    ),
    all<any>(
      `SELECT l.clause_id, l.contract_category_id, c.name
         FROM contract_clause_categories l JOIN contract_categories c ON c.id = l.contract_category_id
        WHERE l.company_id = ? ORDER BY c.name COLLATE NOCASE`,
      [cid],
    ),
  ]);
  const porClausula = new Map<number, { ids: number[]; nomes: string[] }>();
  for (const v of vinculos) {
    const atual = porClausula.get(v.clause_id) ?? { ids: [], nomes: [] };
    atual.ids.push(v.contract_category_id);
    atual.nomes.push(v.name);
    porClausula.set(v.clause_id, atual);
  }
  return linhas.map((l) => ({
    id: l.id,
    title: l.title,
    content: l.content,
    kind: l.kind === "condicional" ? "condicional" : "geral",
    sort_order: Number(l.sort_order) || 0,
    active: Number(l.active) ? 1 : 0,
    categoriaIds: porClausula.get(l.id)?.ids ?? [],
    categorias: porClausula.get(l.id)?.nomes ?? [],
  }));
}

export type EntradaClausula = {
  id?: number;
  title: unknown;
  content: unknown;
  kind: unknown;
  active?: unknown;
  sort_order?: unknown;
  categoriaIds?: unknown;
};

export type ResultadoClausula = { ok: true; id: number } | { ok: false; erro: string };

/** Normaliza a lista de categorias recebida do formulario/JSON. */
function idsDeCategorias(entrada: unknown): number[] {
  const bruto = Array.isArray(entrada) ? entrada : String(entrada ?? "").split(",");
  const ids = bruto
    .map((v) => Number(v))
    .filter((n) => Number.isInteger(n) && n > 0);
  return [...new Set(ids)];
}

/**
 * Cria ou atualiza uma clausula. Clausula condicional exige pelo menos uma
 * categoria: sem categoria ela nunca seria aplicavel e viraria texto morto.
 */
export async function salvarClausula(entrada: EntradaClausula, companyId?: number): Promise<ResultadoClausula> {
  const cid = await empresa(companyId);
  const title = String(entrada.title ?? "").trim().replace(/\s+/g, " ");
  const conteudoBruto = String(entrada.content ?? "").trim();
  // Clausula formatada (HTML do editor) passa pelo MESMO sanitizador do
  // contrato. Texto puro continua gravado exatamente como foi digitado, entao
  // clausula antiga e modelo antigo permanecem identicos.
  const content = clausulaUsaHtml(conteudoBruto) ? sanitizeContractHtml(conteudoBruto) : conteudoBruto;
  const kind: TipoClausula = entrada.kind === "condicional" ? "condicional" : "geral";
  if (title.length < 2 || title.length > 160) return { ok: false, erro: "Informe um título entre 2 e 160 caracteres." };
  if (content.length < 2 || content.length > 20000) {
    return { ok: false, erro: "Informe o conteúdo da cláusula (até 20.000 caracteres)." };
  }

  const categoriaIds = idsDeCategorias(entrada.categoriaIds);
  if (kind === "condicional") {
    if (!categoriaIds.length) {
      return { ok: false, erro: "Cláusula condicional precisa de pelo menos uma categoria contratual." };
    }
    // todas as categorias precisam ser DESTA empresa (isolamento multi-tenant)
    const marcas = categoriaIds.map(() => "?").join(",");
    const validas = await all<{ id: number }>(
      `SELECT id FROM contract_categories WHERE company_id = ? AND id IN (${marcas})`,
      [cid, ...categoriaIds],
    );
    if (validas.length !== categoriaIds.length) {
      return { ok: false, erro: "Categoria contratual inválida para esta empresa." };
    }
  }

  // `active` ausente no formulario de edicao = preserva o estado atual
  const activeInformado = entrada.active !== undefined;
  const active = entrada.active ? 1 : 0;
  const sortOrder = Number.isFinite(Number(entrada.sort_order)) ? Number(entrada.sort_order) : 0;

  let id: number;
  if (entrada.id) {
    const atual = await one<{ id: number; active: number }>(
      `SELECT id, active FROM contract_clauses WHERE id = ? AND company_id = ?`,
      [Number(entrada.id), cid],
    );
    if (!atual) return { ok: false, erro: "Cláusula não encontrada." };
    id = atual.id;
    await run(
      `UPDATE contract_clauses
          SET title = ?, content = ?, kind = ?, active = ?, sort_order = ?, updated_at = datetime('now','localtime')
        WHERE id = ? AND company_id = ?`,
      [title, content, kind, activeInformado ? active : atual.active, sortOrder, id, cid],
    );
  } else {
    id = await insert(
      `INSERT INTO contract_clauses (company_id, title, content, kind, active, sort_order) VALUES (?,?,?,?,?,?)`,
      [cid, title, content, kind, activeInformado ? active : 1, sortOrder],
    );
  }

  // vinculos sempre regravados: o formulario manda a lista completa
  await run(`DELETE FROM contract_clause_categories WHERE clause_id = ? AND company_id = ?`, [id, cid]);
  for (const categoriaId of kind === "condicional" ? categoriaIds : []) {
    await insert(
      `INSERT INTO contract_clause_categories (company_id, clause_id, contract_category_id) VALUES (?,?,?)`,
      [cid, id, categoriaId],
    );
  }
  return { ok: true, id };
}

/**
 * Exclui a clausula do gerenciador. Os contratos JA GERADOS nao dependem dela:
 * o corpo e o snapshot guardam o texto aplicado, entao o historico permanece.
 */
export async function excluirClausula(id: number, companyId?: number): Promise<ResultadoClausula> {
  const cid = await empresa(companyId);
  const atual = await one<{ id: number }>(`SELECT id FROM contract_clauses WHERE id = ? AND company_id = ?`, [
    id,
    cid,
  ]);
  if (!atual) return { ok: false, erro: "Cláusula não encontrada." };
  await run(`DELETE FROM contract_clause_categories WHERE clause_id = ? AND company_id = ?`, [id, cid]);
  await run(`DELETE FROM contract_clauses WHERE id = ? AND company_id = ?`, [id, cid]);
  return { ok: true, id };
}

export async function alternarClausula(id: number, ativo: boolean, companyId?: number): Promise<ResultadoClausula> {
  const cid = await empresa(companyId);
  const r = await run(
    `UPDATE contract_clauses SET active = ?, updated_at = datetime('now','localtime') WHERE id = ? AND company_id = ?`,
    [ativo ? 1 : 0, id, cid],
  );
  return r.meta.changes ? { ok: true, id } : { ok: false, erro: "Cláusula não encontrada." };
}

/** Move a clausula uma posicao para cima/baixo trocando a ordem com a vizinha. */
export async function moverClausula(id: number, direcao: "cima" | "baixo", companyId?: number): Promise<ResultadoClausula> {
  const cid = await empresa(companyId);
  const lista = await clausulasContratuais(cid);
  const indice = lista.findIndex((c) => c.id === id);
  if (indice < 0) return { ok: false, erro: "Cláusula não encontrada." };
  const alvo = direcao === "cima" ? indice - 1 : indice + 1;
  if (alvo < 0 || alvo >= lista.length) return { ok: true, id };
  // regrava a ordem inteira: nao depende de valores pre-existentes unicos
  const reordenada = [...lista];
  [reordenada[indice], reordenada[alvo]] = [reordenada[alvo], reordenada[indice]];
  for (let i = 0; i < reordenada.length; i++) {
    await run(
      `UPDATE contract_clauses SET sort_order = ?, updated_at = datetime('now','localtime')
        WHERE id = ? AND company_id = ?`,
      [i + 1, reordenada[i].id, cid],
    );
  }
  return { ok: true, id };
}

/* ------------------------------------------------------------------ */
/* Produto <-> categoria contratual                                    */
/* ------------------------------------------------------------------ */

export async function categoriasDoProduto(productId: number, companyId?: number): Promise<number[]> {
  const cid = await empresa(companyId);
  const rows = await all<{ contract_category_id: number }>(
    `SELECT contract_category_id FROM product_contract_categories WHERE product_id = ? AND company_id = ?`,
    [productId, cid],
  );
  return rows.map((r) => r.contract_category_id);
}

/** Substitui as categorias contratuais de um produto da propria empresa. */
export async function definirCategoriasDoProduto(
  productId: number,
  categoriaIds: unknown,
  companyId?: number,
): Promise<ResultadoCategoria> {
  const cid = await empresa(companyId);
  const produto = await one<{ id: number }>(`SELECT id FROM products WHERE id = ? AND company_id = ?`, [
    productId,
    cid,
  ]);
  if (!produto) return { ok: false, erro: "Produto não encontrado nesta empresa." };
  const ids = idsDeCategorias(categoriaIds);
  if (ids.length) {
    const marcas = ids.map(() => "?").join(",");
    const validas = await all<{ id: number }>(
      `SELECT id FROM contract_categories WHERE company_id = ? AND id IN (${marcas})`,
      [cid, ...ids],
    );
    if (validas.length !== ids.length) return { ok: false, erro: "Categoria contratual inválida para esta empresa." };
  }
  await run(`DELETE FROM product_contract_categories WHERE product_id = ? AND company_id = ?`, [productId, cid]);
  for (const categoriaId of ids) {
    await insert(
      `INSERT INTO product_contract_categories (company_id, product_id, contract_category_id) VALUES (?,?,?)`,
      [cid, productId, categoriaId],
    );
  }
  return { ok: true, id: productId };
}

/** Produtos da empresa com as categorias contratuais marcadas (tela do gerenciador). */
export async function produtosComCategoriasContratuais(companyId?: number) {
  const cid = await empresa(companyId);
  const [produtos, vinculos] = await Promise.all([
    all<any>(
      `SELECT id, code, name, kind, replace_cents FROM products WHERE company_id = ? ORDER BY name COLLATE NOCASE`,
      [cid],
    ),
    all<any>(
      `SELECT product_id, contract_category_id FROM product_contract_categories WHERE company_id = ?`,
      [cid],
    ),
  ]);
  const porProduto = new Map<number, number[]>();
  for (const v of vinculos) {
    const lista = porProduto.get(v.product_id) ?? [];
    lista.push(v.contract_category_id);
    porProduto.set(v.product_id, lista);
  }
  return produtos.map((p) => ({ ...p, categoriaIds: porProduto.get(p.id) ?? [] }));
}

/* ------------------------------------------------------------------ */
/* Equipamentos fisicos da reserva                                     */
/* ------------------------------------------------------------------ */

export type EquipamentoReserva = {
  product_id: number;
  name: string;
  qty: number;
  /** Valor de reposicao do cadastro do produto (0 = nao configurado). */
  replace_cents: number;
  /** Categorias contratuais do produto (ids e nomes). */
  categoriaIds: number[];
  categorias: string[];
};

/**
 * Equipamentos fisicos da reserva, com quantidade total e categorias.
 *
 * Fonte primaria: reservation_item_components (retrato da reserva) — entao um
 * kit de 10 unidades com 1 mesa + 4 cadeiras rende 10 mesas e 40 cadeiras, e
 * mudar a receita do kit depois nao altera esta reserva.
 *
 * Reserva antiga sem composicao gravada cai nos proprios itens, sem inventar
 * componentes.
 */
export async function equipamentosDaReserva(
  reservationId: number,
  companyId?: number,
): Promise<EquipamentoReserva[]> {
  const cid = await empresa(companyId);

  const [itens, componentes] = await Promise.all([
    all<any>(
      `SELECT i.id, i.product_id, i.qty, p.name, p.kind, p.replace_cents
         FROM reservation_items i JOIN products p ON p.id = i.product_id
        WHERE i.reservation_id = ? AND i.company_id = ? ORDER BY i.id`,
      [reservationId, cid],
    ),
    all<any>(
      `SELECT c.reservation_item_id, c.product_id, c.qty, p.name, p.replace_cents
         FROM reservation_item_components c JOIN products p ON p.id = c.product_id
        WHERE c.reservation_id = ? AND c.company_id = ? ORDER BY c.id`,
      [reservationId, cid],
    ),
  ]);

  const agregado = new Map<number, EquipamentoReserva>();
  const somar = (row: { product_id: number; name: string; replace_cents: number; qty: number }) => {
    const qty = Number(row.qty) || 0;
    if (qty <= 0) return;
    const atual = agregado.get(row.product_id);
    if (atual) atual.qty += qty;
    else
      agregado.set(row.product_id, {
        product_id: row.product_id,
        name: row.name,
        qty,
        replace_cents: Number(row.replace_cents) || 0,
        categoriaIds: [],
        categorias: [],
      });
  };

  if (componentes.length) {
    // componentes fisicos: kits aparecem abertos. Linha 1:1 de produto simples
    // tambem entra aqui e e somada naturalmente.
    for (const c of componentes) somar(c);
  } else {
    for (const i of itens) somar(i);
  }

  // Categorias contratuais: dos componentes fisicos e tambem do produto
  // comercial (o usuario pode classificar o kit diretamente).
  const idsDeProdutos = [...new Set([...agregado.keys(), ...itens.map((i) => i.product_id)])];
  if (idsDeProdutos.length) {
    const marcas = idsDeProdutos.map(() => "?").join(",");
    const cats = await all<any>(
      `SELECT p.product_id, p.contract_category_id, c.name
         FROM product_contract_categories p JOIN contract_categories c ON c.id = p.contract_category_id
        WHERE p.company_id = ? AND p.product_id IN (${marcas})
        ORDER BY c.name COLLATE NOCASE`,
      [cid, ...idsDeProdutos],
    );
    const porProduto = new Map<number, { ids: number[]; nomes: string[] }>();
    for (const c of cats) {
      const atual = porProduto.get(c.product_id) ?? { ids: [], nomes: [] };
      if (!atual.ids.includes(c.contract_category_id)) {
        atual.ids.push(c.contract_category_id);
        atual.nomes.push(c.name);
      }
      porProduto.set(c.product_id, atual);
    }
    // categoria do produto comercial (kit) vale para os componentes DELE
    const componentesPorItem = new Map<number, number[]>();
    for (const c of componentes) {
      const lista = componentesPorItem.get(c.reservation_item_id) ?? [];
      if (!lista.includes(c.product_id)) lista.push(c.product_id);
      componentesPorItem.set(c.reservation_item_id, lista);
    }
    for (const item of itens) {
      const doKit = porProduto.get(item.product_id);
      if (!doKit) continue;
      for (const produtoId of componentesPorItem.get(item.id) ?? []) {
        const equipamento = agregado.get(produtoId);
        if (!equipamento) continue;
        for (let i = 0; i < doKit.ids.length; i++) {
          if (!equipamento.categoriaIds.includes(doKit.ids[i])) {
            equipamento.categoriaIds.push(doKit.ids[i]);
            equipamento.categorias.push(doKit.nomes[i]);
          }
        }
      }
    }
    for (const equipamento of agregado.values()) {
      const proprias = porProduto.get(equipamento.product_id);
      if (!proprias) continue;
      for (let i = 0; i < proprias.ids.length; i++) {
        if (!equipamento.categoriaIds.includes(proprias.ids[i])) {
          equipamento.categoriaIds.push(proprias.ids[i]);
          equipamento.categorias.push(proprias.nomes[i]);
        }
      }
    }
  }

  return [...agregado.values()];
}

/* ------------------------------------------------------------------ */
/* Clausulas aplicaveis a reserva                                      */
/* ------------------------------------------------------------------ */

export type ClausulaAplicada = {
  id: number;
  title: string;
  content: string;
  kind: TipoClausula;
  sort_order: number;
};

export type SelecaoDeClausulas = {
  clausulas: ClausulaAplicada[];
  equipamentos: EquipamentoReserva[];
  categoriaIds: number[];
};

/**
 * Clausulas que este contrato deve receber:
 *   - todas as GERAIS ativas;
 *   - as CONDICIONAIS ativas cujo conjunto de categorias intersecta as
 *     categorias presentes na reserva.
 *
 * Uma clausula ligada a mesa E cadeira aparece UMA vez quando a reserva tem as
 * duas. Desativadas nunca entram. Ordem: sort_order e depois id.
 */
export async function clausulasAplicaveis(
  reservationId: number,
  companyId?: number,
): Promise<SelecaoDeClausulas> {
  const cid = await empresa(companyId);
  const equipamentos = await equipamentosDaReserva(reservationId, cid);
  const categoriaIds = [...new Set(equipamentos.flatMap((e) => e.categoriaIds))];
  const todas = await clausulasContratuais(cid);
  const aplicaveis = todas.filter(
    (c) =>
      c.active === 1 && (c.kind === "geral" || c.categoriaIds.some((id) => categoriaIds.includes(id))),
  );

  // ordem definida pelo usuario; empate pelo id (estavel)
  aplicaveis.sort((a, b) => a.sort_order - b.sort_order || a.id - b.id);

  // sem titulo repetido e sem clausula duplicada
  const vistos = new Set<number>();
  const titulos = new Set<string>();
  const clausulas: ClausulaAplicada[] = [];
  for (const c of aplicaveis) {
    const chaveTitulo = c.title.trim().toLowerCase();
    if (vistos.has(c.id) || titulos.has(chaveTitulo)) continue;
    vistos.add(c.id);
    titulos.add(chaveTitulo);
    clausulas.push({ id: c.id, title: c.title.trim(), content: c.content.trim(), kind: c.kind, sort_order: c.sort_order });
  }
  return { clausulas, equipamentos, categoriaIds };
}

/* ------------------------------------------------------------------ */
/* Renderizacao dos blocos                                             */
/* ------------------------------------------------------------------ */

/**
 * Conteudo de UMA clausula em HTML.
 *
 * Clausula formatada entra como HTML e passa de novo pelo sanitizador:
 * gravacao e exibicao sao as duas portas, como no corpo do contrato. Clausula
 * antiga em texto puro segue o caminho de sempre — escapada, com as quebras
 * preservadas — para nenhum contrato existente mudar de aparencia.
 */
export function conteudoClausulaHtml(clausula: { content: string }): string {
  if (clausulaUsaHtml(clausula.content)) {
    const html = sanitizeContractHtml(clausula.content);
    // conteudo que ja abre em bloco mantem os proprios paragrafos; o resto
    // ganha um <p> para nao colar no titulo da clausula
    return /^\s*<(?:p|div|ul|ol|h[1-4])\b/i.test(html) ? html : `<p>${html}</p>`;
  }
  return `<p>${esc(clausula.content).replace(/\r?\n/g, "<br>")}</p>`;
}

/** Bloco de clausulas em texto puro, numerado e separado por titulo. */
export function clausulasTexto(clausulas: ClausulaAplicada[]): string {
  if (!clausulas.length) return "";
  return clausulas
    .map((c, i) => `${i + 1}. ${c.title.toUpperCase()}\n${htmlParaTextoSimples(c.content)}`)
    .join("\n\n");
}

/**
 * Bloco de clausulas em HTML (conteudo escapado, quebras preservadas).
 *
 * O documento tem margem zero entre paragrafos (o contrato vem colado, como
 * no modelo), entao a linha em branco pedida no layout e um paragrafo vazio:
 * um depois do titulo do bloco e um depois de cada clausula, separando uma da
 * outra. Modelo em texto puro ja separa com linha vazia (clausulasTexto).
 */
export function clausulasHtml(clausulas: ClausulaAplicada[]): string {
  if (!clausulas.length) return "";
  const itens = clausulas.map(
    (c, i) =>
      `<p><b>${i + 1}. ${esc(c.title.toUpperCase())}</b></p>${conteudoClausulaHtml(c)}<p><br></p>`,
  );
  return `<p><b>CLÁUSULAS CONTRATUAIS</b></p><p><br></p>${itens.join("")}`;
}

/** Linhas da relacao de valores de reposicao (equipamentos da reserva). */
export function linhasValoresReposicao(equipamentos: EquipamentoReserva[]): string[] {
  return equipamentos
    .filter((e) => e.qty > 0)
    .map((e) =>
      e.replace_cents > 0
        ? `${e.qty} x ${e.name} — ${money(e.replace_cents)} por unidade`
        : `${e.qty} x ${e.name} — valor de reposição não configurado`,
    );
}

/**
 * O bloco de reposicao so existe quando a empresa configurou pelo menos um dos
 * equipamentos da reserva. Empresa que nunca usou este cadastro continua com o
 * contrato exatamente como antes — nenhuma tabela vazia ou inventada entra no
 * documento.
 */
function temReposicaoConfigurada(equipamentos: EquipamentoReserva[]): boolean {
  return equipamentos.some((e) => e.qty > 0 && e.replace_cents > 0);
}

/** Bloco de valores de reposicao em texto puro. Vazio quando nao ha itens. */
export function valoresReposicaoTexto(equipamentos: EquipamentoReserva[]): string {
  if (!temReposicaoConfigurada(equipamentos)) return "";
  const linhas = linhasValoresReposicao(equipamentos);
  if (!linhas.length) return "";
  const algumSemValor = equipamentos.some((e) => e.qty > 0 && e.replace_cents <= 0);
  return [
    "VALORES DE REPOSIÇÃO",
    "",
    "Aplicáveis somente aos equipamentos desta locação:",
    ...linhas.map((l) => `- ${l}`),
    ...(algumSemValor
      ? ["", "Equipamento sem valor de reposição cadastrado deve ser tratado pela locadora antes da cobrança."]
      : []),
  ].join("\n");
}

/** Bloco de valores de reposicao em HTML. */
export function valoresReposicaoHtml(equipamentos: EquipamentoReserva[]): string {
  if (!temReposicaoConfigurada(equipamentos)) return "";
  const linhas = linhasValoresReposicao(equipamentos);
  if (!linhas.length) return "";
  const algumSemValor = equipamentos.some((e) => e.qty > 0 && e.replace_cents <= 0);
  return (
    `<p><b>VALORES DE REPOSIÇÃO</b></p><p>Aplicáveis somente aos equipamentos desta locação:</p>` +
    itensParaHtml(linhas) +
    (algumSemValor
      ? "<p>Equipamento sem valor de reposição cadastrado deve ser tratado pela locadora antes da cobrança.</p>"
      : "")
  );
}

/**
 * Insere um bloco antes do fecho do documento (ultima linha de assinatura ou,
 * na falta dela, a linha "Cidade, data por extenso"). Sem fecho reconhecivel o
 * bloco vai para o fim — nunca some.
 *
 * E isso que faz o contrato receber as clausulas/valores sem o cliente
 * reconstruir o modelo: quem nao usa {{clausulas}} continua com o documento
 * completo e na ordem certa.
 */
export function inserirAntesDoFecho(corpo: string, bloco: string, html: boolean): string {
  const texto = String(corpo ?? "");
  const limpo = String(bloco ?? "").trim();
  if (!limpo) return texto;
  const insercao = html ? `${limpo}<p><br></p>` : `${limpo}\n\n`;

  /** Ultima linha que casa com o padrao (o indice aponta para o inicio dela). */
  const ultimaLinha = (padrao: RegExp): number => {
    const re = new RegExp(`(?:^|\\n)[ \\t]*(?:${padrao.source})[ \\t]*$`, "gim");
    let corte = -1;
    let m: RegExpExecArray | null;
    while ((m = re.exec(texto))) corte = m.index + (m[0].startsWith("\n") ? 1 : 0);
    return corte;
  };

  // 1) fecho por extenso ("Uberlândia, 12 de setembro de 2026."): os blocos
  //    entram ANTES da data/assinatura, como em qualquer contrato
  const dataFecho = ultimaLinha(/[^,\n<>]{2,60},\s*\d{1,2}\s+de\s+[^\n,]{3,30}\s+de\s+\d{4}\.?/);
  if (dataFecho >= 0) return `${texto.slice(0, dataFecho)}${insercao}${texto.slice(dataFecho)}`;

  // 2) sem data: antes da ultima linha de assinatura
  const assinatura = ultimaLinha(/_{5,}[^\n]*/);
  if (assinatura >= 0) return `${texto.slice(0, assinatura)}${insercao}${texto.slice(assinatura)}`;

  return html ? `${texto}${insercao}` : `${texto}\n\n${limpo}\n`;
}

/** JSON do snapshot gravado no contrato no momento da geracao. */
export function snapshotClausulas(clausulas: ClausulaAplicada[]): string {
  return JSON.stringify(
    clausulas.map((c, i) => ({ ordem: i + 1, id: c.id, titulo: c.title, tipo: c.kind, conteudo: c.content })),
  );
}

export function snapshotReposicoes(equipamentos: EquipamentoReserva[]): string {
  return JSON.stringify(
    equipamentos.map((e) => ({
      product_id: e.product_id,
      nome: e.name,
      quantidade: e.qty,
      valor_reposicao_cents: e.replace_cents,
      configurado: e.replace_cents > 0,
      categorias: e.categorias,
    })),
  );
}
