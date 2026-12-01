import Link from "next/link";
import { requireModule } from "@/lib/auth";
import { ehAdmin } from "@/lib/roles";
import { categoriasContratuais, clausulasContratuais, produtosComCategoriasContratuais } from "@/lib/contract-clauses";
import { Alerta, Badge, Empty, Field, PageHeader, Section } from "@/components/ui";
import { SubmitButton } from "@/components/SubmitButton";
import EditorContrato from "@/components/EditorContrato";
import ContratoTexto from "@/components/ContratoTexto";
import {
  alternarClausulaAction,
  criarCategoriaAction,
  editarCategoriaAction,
  excluirCategoriaAction,
  excluirClausulaAction,
  moverClausulaAction,
  salvarCategoriasDoProdutoAction,
  salvarClausulaAction,
} from "./actions";

export const dynamic = "force-dynamic";

/**
 * Gerenciador de clausulas contratuais (Configuracoes > Modelos).
 *
 * As clausulas NAO sao fixas no codigo: titulo, texto, tipo, ordem, estado e
 * categorias sao cadastro da empresa. Exemplos iniciais sao apenas sugestao
 * editavel — nada aqui e obrigatorio.
 */
export default async function ClausulasPage({
  searchParams,
}: {
  searchParams: Promise<{ erro?: string; ok?: string }>;
}) {
  const ctx = await requireModule("configuracoes");
  const admin = ehAdmin(ctx.user.role);
  const { erro, ok } = await searchParams;

  const [categorias, clausulas, produtos] = await Promise.all([
    categoriasContratuais(ctx.companyId),
    clausulasContratuais(ctx.companyId),
    produtosComCategoriasContratuais(ctx.companyId),
  ]);

  return (
    <div className="space-y-4">
      <PageHeader
        title="Cláusulas contratuais"
        subtitle="Crie categorias, escreva as cláusulas e associe aos produtos — o contrato usa só o que se aplica à reserva"
        action={
          <Link
            href="/configuracoes?aba=modelos"
            className="inline-flex items-center rounded-xl border border-nuvem-300 bg-white px-4 py-2.5 text-sm font-semibold"
          >
            Voltar aos modelos
          </Link>
        }
      />

      {erro && <Alerta tone="vermelho">{erro}</Alerta>}
      {ok && <Alerta tone="verde">{ok}</Alerta>}
      {!admin && (
        <Alerta tone="ambar">
          Somente o administrador da empresa pode criar, editar ou excluir cláusulas e categorias.
        </Alerta>
      )}

      <Alerta tone="azul" title="Como o contrato escolhe as cláusulas">
        <p className="text-xs">
          Cláusulas <b>gerais</b> ativas entram em todos os contratos. Cláusulas <b>condicionais</b> ativas entram
          somente quando a reserva tem algum equipamento associado às categorias escolhidas — uma vez, mesmo que a
          reserva tenha várias delas. Os valores de reposição do contrato vêm do cadastro de cada produto e aparecem
          apenas para os equipamentos efetivamente locados (kits são abertos nos seus componentes).
        </p>
      </Alerta>

      {admin && (
        <Section title="Nova cláusula">
          <form action={salvarClausulaAction} className="space-y-3">
            <Field label="Título">
              <input name="title" className="campo" maxLength={160} required placeholder="Ex.: Conservação das mesas" />
            </Field>
            <Field label="Tipo">
              <select name="kind" defaultValue="geral" className="campo">
                <option value="geral">Geral — sempre incluída nos contratos</option>
                <option value="condicional">Condicional — só para as categorias marcadas</option>
              </select>
            </Field>
            <Field label="Categorias contratuais" hint="Para cláusula condicional, marque uma ou mais categorias. Em cláusula geral, não é necessário.">
              {categorias.length === 0 ? (
                <p className="text-sm text-stone-500">Nenhuma categoria cadastrada ainda — crie abaixo.</p>
              ) : (
                <div className="flex flex-wrap gap-2">
                  {categorias.map((c) => (
                    <label
                      key={c.id}
                      className="flex items-center gap-2 rounded-xl border border-nuvem-300 px-3 py-2 text-sm"
                    >
                      <input type="checkbox" name="categorias" value={c.id} className="h-4 w-4" />
                      {c.name}
                    </label>
                  ))}
                </div>
              )}
            </Field>
            <Field
              label="Conteúdo da cláusula"
              hint="Use a barra para formatar (negrito, itálico, listas, alinhamento…). A formatação aparece nos contratos com modelo formatado; no modelo em texto puro ela é convertida para texto simples."
            >
              <EditorContrato
                name="content"
                valorInicial=""
                rotulo="Conteúdo da cláusula"
                className="min-h-[14rem] max-h-[28rem]"
              />
            </Field>
            <Field label="Ordem de apresentação" hint="Menor número aparece antes. A ordem pode ser ajustada depois pelos botões ↑/↓.">
              <input
                name="sort_order"
                type="number"
                step={1}
                defaultValue={clausulas.length + 1}
                className="campo w-32"
              />
            </Field>
            <SubmitButton>Criar cláusula</SubmitButton>
          </form>
        </Section>
      )}

      <Section title={`Cláusulas cadastradas (${clausulas.length})`}>
        {clausulas.length === 0 ? (
          <Empty>Nenhuma cláusula cadastrada. Os contratos seguem usando apenas o modelo de contrato.</Empty>
        ) : (
          <ul className="space-y-2">
            {clausulas.map((c) => (
              <li key={c.id} className="rounded-xl border border-nuvem-300 bg-white p-3">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <span className="min-w-0">
                    <span className="block text-sm font-bold text-tinta-900">
                      {c.sort_order}. {c.title}
                    </span>
                    <span className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-stone-500">
                      <Badge tone={c.kind === "geral" ? "cinza" : "ambar"}>
                        {c.kind === "geral" ? "geral" : "condicional"}
                      </Badge>
                      <Badge tone={c.active ? "verde" : "cinza"}>{c.active ? "ativa" : "inativa"}</Badge>
                      {c.kind === "condicional" && (
                        <span>{c.categorias.length ? c.categorias.join(", ") : "sem categoria"}</span>
                      )}
                    </span>
                  </span>
                  {admin && (
                    <span className="flex shrink-0 flex-wrap items-center gap-1">
                      <form action={moverClausulaAction}>
                        <input type="hidden" name="id" value={c.id} />
                        <input type="hidden" name="direcao" value="cima" />
                        <SubmitButton variant="secundario" className="px-2 py-1 text-xs">
                          ↑
                        </SubmitButton>
                      </form>
                      <form action={moverClausulaAction}>
                        <input type="hidden" name="id" value={c.id} />
                        <input type="hidden" name="direcao" value="baixo" />
                        <SubmitButton variant="secundario" className="px-2 py-1 text-xs">
                          ↓
                        </SubmitButton>
                      </form>
                      <form action={alternarClausulaAction}>
                        <input type="hidden" name="id" value={c.id} />
                        <input type="hidden" name="ativo" value={c.active ? "0" : "1"} />
                        <SubmitButton variant="secundario" className="px-2 py-1 text-xs">
                          {c.active ? "Desativar" : "Ativar"}
                        </SubmitButton>
                      </form>
                      <form action={excluirClausulaAction}>
                        <input type="hidden" name="id" value={c.id} />
                        <SubmitButton
                          variant="perigo"
                          className="px-2 py-1 text-xs"
                          confirm={`Excluir a cláusula "${c.title}"? Os contratos já gerados mantêm o texto aplicado na época.`}
                        >
                          Excluir
                        </SubmitButton>
                      </form>
                    </span>
                  )}
                </div>

                <ContratoTexto texto={c.content} className="mt-2 text-sm text-stone-600" />

                {admin && (
                  <details className="mt-2">
                    <summary className="cursor-pointer text-xs font-semibold text-marca-600">Editar cláusula</summary>
                    <form action={salvarClausulaAction} className="mt-2 space-y-2">
                      <input type="hidden" name="id" value={c.id} />
                      <Field label="Título">
                        <input name="title" defaultValue={c.title} className="campo" maxLength={160} required />
                      </Field>
                      <Field label="Tipo">
                        <select name="kind" defaultValue={c.kind} className="campo">
                          <option value="geral">Geral</option>
                          <option value="condicional">Condicional</option>
                        </select>
                      </Field>
                      <Field label="Categorias contratuais">
                        <div className="flex flex-wrap gap-2">
                          {categorias.map((cat) => (
                            <label
                              key={cat.id}
                              className="flex items-center gap-2 rounded-xl border border-nuvem-300 px-3 py-2 text-sm"
                            >
                              <input
                                type="checkbox"
                                name="categorias"
                                value={cat.id}
                                defaultChecked={c.categoriaIds.includes(cat.id)}
                                className="h-4 w-4"
                              />
                              {cat.name}
                            </label>
                          ))}
                        </div>
                      </Field>
                      <Field label="Conteúdo">
                        <EditorContrato
                          name="content"
                          valorInicial={c.content}
                          rotulo={`Conteúdo da cláusula ${c.title}`}
                          className="min-h-[14rem] max-h-[28rem]"
                        />
                      </Field>
                      <Field label="Ordem">
                        <input
                          name="sort_order"
                          type="number"
                          step={1}
                          defaultValue={c.sort_order}
                          className="campo w-32"
                        />
                      </Field>
                      <SubmitButton>Salvar cláusula</SubmitButton>
                    </form>
                  </details>
                )}
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section title={`Categorias contratuais (${categorias.length})`}>
        <p className="mb-3 text-sm text-stone-600">
          A categoria contratual é independente do nome comercial e da categoria de estoque. É ela que liga produtos e
          cláusulas — crie quantas precisar, sem alteração no sistema.
        </p>
        {admin && (
          <form action={criarCategoriaAction} className="mb-4 flex flex-wrap gap-2">
            <input name="name" placeholder="Nova categoria contratual" className="campo min-w-0 flex-1 basis-56" maxLength={60} required />
            <input name="notes" placeholder="Observação (opcional)" className="campo min-w-0 flex-1 basis-56" />
            <SubmitButton>Adicionar categoria</SubmitButton>
          </form>
        )}
        {categorias.length === 0 ? (
          <Empty>Nenhuma categoria contratual cadastrada.</Empty>
        ) : (
          <ul className="space-y-1.5">
            {categorias.map((c) => (
              <li key={c.id} className="rounded-xl border border-nuvem-300 bg-white px-3 py-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-sm font-medium">
                    {c.name}{" "}
                    <span className="text-xs text-stone-400">
                      ({c.produtos} produto(s), {c.clausulas} cláusula(s))
                    </span>
                  </span>
                  {admin && (
                    <span className="flex items-center gap-1">
                      <form action={editarCategoriaAction} className="flex items-center gap-1">
                        <input type="hidden" name="id" value={c.id} />
                        <input name="name" defaultValue={c.name} className="campo w-44" maxLength={60} required />
                        <SubmitButton variant="secundario" className="px-2 py-1 text-xs">
                          Salvar
                        </SubmitButton>
                      </form>
                      <form action={excluirCategoriaAction}>
                        <input type="hidden" name="id" value={c.id} />
                        <SubmitButton
                          variant="perigo"
                          className="px-2 py-1 text-xs"
                          confirm={`Excluir a categoria ${c.name}? Só é possível quando não há produtos nem cláusulas vinculados.`}
                        >
                          Excluir
                        </SubmitButton>
                      </form>
                    </span>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section title="Produtos e categorias contratuais">
        <p className="mb-3 text-sm text-stone-600">
          Marque as categorias que descrevem cada produto ou kit. A composição do kit continua sendo a dos componentes —
          a reserva é classificada pelos equipamentos físicos que ela leva.
        </p>
        {produtos.length === 0 ? (
          <Empty>Nenhum produto cadastrado.</Empty>
        ) : (
          <ul className="space-y-1.5">
            {produtos.map((p) => (
              <li key={p.id} className="rounded-xl border border-nuvem-300 bg-white px-3 py-2.5">
                <form action={salvarCategoriasDoProdutoAction} className="flex flex-wrap items-center gap-2">
                  <input type="hidden" name="product_id" value={p.id} />
                  <span className="min-w-0 flex-1 basis-56">
                    <span className="block text-sm font-semibold">{p.name}</span>
                    <span className="block text-xs text-stone-500">
                      {p.code}
                      {p.kind === "kit" ? " · kit" : ""}
                      {p.replace_cents > 0 ? "" : " · sem valor de reposição"}
                    </span>
                  </span>
                  <span className="flex flex-wrap items-center gap-1.5">
                    {categorias.map((c) => (
                      <label
                        key={c.id}
                        className="flex items-center gap-1.5 rounded-xl border border-nuvem-300 px-2.5 py-1.5 text-xs"
                      >
                        <input
                          type="checkbox"
                          name="categorias"
                          value={c.id}
                          defaultChecked={p.categoriaIds.includes(c.id)}
                          disabled={!admin}
                          className="h-3.5 w-3.5"
                        />
                        {c.name}
                      </label>
                    ))}
                  </span>
                  {admin && (
                    <SubmitButton variant="secundario" className="px-3 py-1.5 text-xs">
                      Salvar
                    </SubmitButton>
                  )}
                </form>
              </li>
            ))}
          </ul>
        )}
      </Section>
    </div>
  );
}
