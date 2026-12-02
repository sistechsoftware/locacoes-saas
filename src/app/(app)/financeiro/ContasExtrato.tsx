import Link from "next/link";
import { Badge, Empty, Section, Stat } from "@/components/ui";
import { SubmitButton } from "@/components/SubmitButton";
import MoneyInput from "@/components/MoneyInput";
import { dateBR, money } from "@/lib/format";
import type { ContaResumo, Extrato } from "@/lib/extrato";
import { separarNotas } from "@/lib/lancamentos";
import {
  deleteExpense,
  editarEntrada,
  editarSaida,
  estornarEntrada,
  excluirEntrada,
} from "./actions";

/**
 * Contas correntes + extrato, dentro da tela Financeiro.
 *
 * Antes, conta e saldo só existiam em Configurações › Contas, e o extrato
 * aparecia reduzido dentro da aba de Transferências (só `payments`). Aqui as
 * contas viram cartões com saldo real e cada uma abre o extrato COMPLETO —
 * entradas, saídas, estornos e os dois lados das transferências.
 *
 * Os cartões são links (GET) para o próprio Financeiro: nada de estado no
 * cliente, nada de JavaScript necessário para navegar, e o filtro de período
 * acompanha a seleção.
 */

function hrefConta(contaId: number, de: string, ate: string) {
  const p = new URLSearchParams({ aba: "contas", conta: String(contaId), de, ate });
  return `/financeiro?${p}`;
}

export default function ContasExtrato({
  contas,
  extrato,
  semConta,
  de,
  ate,
  admin,
  categoriasEntrada,
  categoriasSaida,
  contasAtivas,
  hoje,
  tipoAtual,
  catAtual,
  qAtual,
}: {
  contas: ContaResumo[];
  extrato: Extrato | null;
  semConta: number;
  de: string;
  ate: string;
  admin: boolean;
  categoriasEntrada: string[];
  categoriasSaida: string[];
  contasAtivas: { id: number; name: string }[];
  hoje: string;
  tipoAtual: string;
  catAtual: string;
  qAtual: string;
}) {
  const saldoTotal = contas.reduce((s, c) => s + c.saldoCents, 0);
  /* A conta aberta entra na lista do formulário mesmo se estiver inativa:
     sem isso, salvar a edição jogaria o lançamento para "sem conta". */
  const contasDoFormulario =
    extrato && !contasAtivas.some((c) => c.id === extrato.conta.id)
      ? [{ id: extrato.conta.id, name: extrato.conta.name }, ...contasAtivas]
      : contasAtivas;

  return (
    <div className="space-y-4">
      <Section
        title={`Contas correntes (${contas.length})`}
        action={
          <Link href="/configuracoes?aba=contas" className="text-xs font-semibold text-marca-600">
            Gerenciar contas
          </Link>
        }
      >
        {contas.length === 0 ? (
          <Empty>
            Nenhuma conta cadastrada. Cadastre sua conta bancária, caixa ou conta digital em Configurações › Contas
            para acompanhar saldo e extrato por aqui.
          </Empty>
        ) : (
          <>
            <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
              {contas.map((c) => {
                const selecionada = extrato?.conta.id === c.id;
                return (
                  <Link
                    key={c.id}
                    href={hrefConta(c.id, de, ate)}
                    className={`rounded-xl border p-3 transition hover:border-marca-300 ${
                      selecionada ? "border-marca-500 bg-marca-50/40" : "border-nuvem-300 bg-white"
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="truncate text-sm font-bold text-tinta-900">{c.name}</p>
                        <p className="truncate text-xs text-stone-500">
                          {c.bank ? `${c.bank} · ` : ""}
                          {rotuloTipoConta(c.kind)}
                          {c.active ? "" : " · inativa"}
                        </p>
                      </div>
                      {c.is_cash_account ? <Badge tone="terracota">Espécie</Badge> : null}
                    </div>
                    <p className={`mt-2 text-lg font-bold ${c.saldoCents < 0 ? "text-red-600" : "text-tinta-900"}`}>
                      {money(c.saldoCents)}
                    </p>
                    <p className="mt-0.5 text-xs text-stone-500">
                      período: <span className="text-emerald-700">+{money(c.periodoEntradasCents)}</span> ·{" "}
                      <span className="text-red-600">−{money(c.periodoSaidasCents)}</span>
                    </p>
                  </Link>
                );
              })}
            </div>
            <p className="mt-2 flex flex-wrap items-center justify-between gap-2 text-xs text-stone-500">
              <span>
                Saldo total das contas: <b className="text-tinta-900">{money(saldoTotal)}</b> · selecione uma conta
                para ver o extrato.
              </span>
              {semConta > 0 && (
                <span className="text-amber-700">
                  {semConta} lançamento(s) no período sem conta vinculada — eles não entram nos saldos acima.
                </span>
              )}
            </p>
          </>
        )}
      </Section>

      {extrato && (
        <Section
          title={`Extrato — ${extrato.conta.name}`}
          action={
            <Link href={`/financeiro?aba=contas&de=${de}&ate=${ate}`} className="text-xs font-semibold text-marca-600">
              Fechar extrato
            </Link>
          }
        >
          <div className="mb-3 grid grid-cols-2 gap-2.5 lg:grid-cols-4">
            <Stat label="Saldo inicial do período" value={money(extrato.saldoInicialCents)} />
            <Stat label="Entradas" value={money(extrato.entradasCents)} tone="verde" />
            <Stat label="Saídas" value={money(extrato.saidasCents)} tone="vermelho" />
            <Stat
              label="Saldo final"
              value={money(extrato.saldoFinalCents)}
              tone={extrato.saldoFinalCents < 0 ? "vermelho" : "verde"}
            />
          </div>

          <form action="/financeiro" className="pilha-filtros mb-3">
            <input type="hidden" name="aba" value="contas" />
            <input type="hidden" name="conta" value={extrato.conta.id} />
            <input type="hidden" name="de" value={de} />
            <input type="hidden" name="ate" value={ate} />
            <select name="tipo" defaultValue={tipoAtual} className="campo min-w-0 basis-36">
              <option value="todas">Todos os tipos</option>
              <option value="entrada">Entradas</option>
              <option value="saida">Saídas</option>
              <option value="transferencia">Transferências</option>
            </select>
            <select name="cat" defaultValue={catAtual} className="campo min-w-0 basis-44">
              <option value="todas">Todas as categorias</option>
              {extrato.categorias.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
            <input name="q" defaultValue={qAtual} placeholder="Buscar descrição…" className="campo min-w-0 flex-1 basis-40" />
            <button className="w-full rounded-xl bg-marca-600 px-4 py-2.5 text-sm font-semibold text-white sm:w-auto">
              Filtrar
            </button>
          </form>

          {extrato.linhas.length === 0 ? (
            <Empty>Nenhuma movimentação nesta conta com os filtros atuais.</Empty>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[46rem] border-collapse text-sm">
                <thead>
                  <tr className="border-b border-nuvem-200 text-left text-xs uppercase tracking-wide text-stone-500">
                    <th className="py-2 pr-2 font-semibold">Data</th>
                    <th className="py-2 pr-2 font-semibold">Descrição</th>
                    <th className="py-2 pr-2 font-semibold">Categoria</th>
                    <th className="py-2 pr-2 font-semibold">Tipo</th>
                    <th className="py-2 pr-2 text-right font-semibold">Valor</th>
                    <th className="py-2 pr-2 text-right font-semibold">Saldo</th>
                    <th className="py-2 font-semibold">Ações</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-nuvem-200">
                  {extrato.linhas.map((l) => (
                    <tr key={l.chave} className="align-top">
                      <td className="whitespace-nowrap py-2 pr-2 text-xs text-stone-600">{dateBR(l.data)}</td>
                      <td className="py-2 pr-2">
                        <p className="text-sm font-semibold text-tinta-900">{l.descricao}</p>
                        <p className="text-xs text-stone-500">
                          {l.origem}
                          {l.reservaId ? (
                            <>
                              {" · "}
                              <Link href={`/reservas/${l.reservaId}`} className="text-marca-600">
                                abrir reserva
                              </Link>
                            </>
                          ) : null}
                        </p>
                        {l.editavel && (
                          <details className="mt-1">
                            <summary className="cursor-pointer text-xs font-semibold text-marca-600">Editar</summary>
                            <FormEdicao
                              linha={l}
                              de={de}
                              ate={ate}
                              contaId={extrato.conta.id}
                              contas={contasDoFormulario}
                              categorias={l.fonte === "pagamento" ? categoriasEntrada : categoriasSaida}
                              hoje={hoje}
                            />
                          </details>
                        )}
                      </td>
                      <td className="py-2 pr-2 text-xs text-stone-600">{l.categoria}</td>
                      <td className="py-2 pr-2">
                        {l.tipo === "transferencia" ? (
                          <Badge tone="azul">Transferência</Badge>
                        ) : l.tipo === "entrada" ? (
                          <Badge tone="verde">Entrada</Badge>
                        ) : (
                          <Badge tone="vermelho">Saída</Badge>
                        )}
                      </td>
                      <td
                        className={`whitespace-nowrap py-2 pr-2 text-right font-bold ${
                          l.valorCents < 0 ? "text-red-600" : "text-emerald-600"
                        }`}
                      >
                        {l.valorCents < 0 ? "−" : "+"}
                        {money(Math.abs(l.valorCents))}
                      </td>
                      <td className="whitespace-nowrap py-2 pr-2 text-right text-xs font-semibold text-stone-600">
                        {money(l.saldoCents)}
                      </td>
                      <td className="py-2">
                        {admin && l.editavel ? (
                          <div className="flex flex-col gap-1">
                            <form action={l.fonte === "pagamento" ? excluirEntrada : deleteExpense}>
                              <input type="hidden" name="id" value={l.id} />
                              <input type="hidden" name="aba" value="contas" />
                              <input type="hidden" name="conta" value={extrato.conta.id} />
                              <input type="hidden" name="de" value={de} />
                              <input type="hidden" name="ate" value={ate} />
                              <SubmitButton
                                variant="perigo"
                                confirm="Excluir este lançamento? Ele sai do extrato e o saldo é recalculado."
                                className="px-2 py-1 text-xs"
                              >
                                Excluir
                              </SubmitButton>
                            </form>
                            {l.fonte === "pagamento" && l.estornavel && (
                              <form action={estornarEntrada}>
                                <input type="hidden" name="payment_id" value={l.id} />
                                <input type="hidden" name="aba" value="contas" />
                                <input type="hidden" name="conta" value={extrato.conta.id} />
                                <input type="hidden" name="de" value={de} />
                                <input type="hidden" name="ate" value={ate} />
                                <SubmitButton
                                  variant="secundario"
                                  confirm="Estornar este recebimento? A devolução entra como linha negativa e o original continua no histórico."
                                  className="px-2 py-1 text-xs"
                                >
                                  Estornar
                                </SubmitButton>
                              </form>
                            )}
                          </div>
                        ) : (
                          <span className="text-xs text-stone-400">—</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <p className="mt-2 text-xs text-stone-500">
            Transferências entre contas aparecem nos dois extratos e não entram em receita nem despesa. O saldo após
            cada linha é recalculado a partir das movimentações — nunca guardado.
          </p>
        </Section>
      )}
    </div>
  );
}

/** Formulário de correção de uma linha do extrato (entrada ou saída). */
function FormEdicao({
  linha,
  de,
  ate,
  contaId,
  contas,
  categorias,
  hoje,
}: {
  linha: Extrato["linhas"][number];
  de: string;
  ate: string;
  contaId: number;
  contas: { id: number; name: string }[];
  categorias: string[];
  hoje: string;
}) {
  const { descricao, observacao } = separarNotas(linha.descricao);
  const action = linha.fonte === "pagamento" ? editarEntrada : editarSaida;
  const categoriaAtual = linha.categoria;
  const listaCategorias = categorias.includes(categoriaAtual) ? categorias : [categoriaAtual, ...categorias];

  return (
    <form action={action} className="mt-1 grid grid-cols-2 gap-2 rounded-xl border border-nuvem-300 bg-white p-2">
      <input type="hidden" name="id" value={linha.id} />
      <input type="hidden" name="aba" value="contas" />
      <input type="hidden" name="conta" value={contaId} />
      <input type="hidden" name="de" value={de} />
      <input type="hidden" name="ate" value={ate} />
      <input
        name="descricao"
        defaultValue={descricao}
        placeholder="Descrição *"
        required
        maxLength={120}
        className="campo col-span-2"
      />
      <MoneyInput name="amount" defaultCents={Math.abs(linha.valorCents)} className="campo" aria-label="Valor" />
      <input
        name="date"
        type="date"
        defaultValue={String(linha.data).slice(0, 10) || hoje}
        className="campo"
        aria-label="Data"
      />
      <select name="category" defaultValue={categoriaAtual} className="campo">
        {listaCategorias.map((c) => (
          <option key={c} value={c}>
            {c}
          </option>
        ))}
      </select>
      <select name="account_id" defaultValue={String(contaId)} className="campo">
        {contas.map((c) => (
          <option key={c.id} value={c.id}>
            {c.name}
          </option>
        ))}
      </select>
      <input
        name="observacao"
        defaultValue={observacao}
        placeholder="Observação"
        maxLength={120}
        className="campo col-span-2"
      />
      <SubmitButton variant="secundario" className="col-span-2 w-full">
        Salvar alteração
      </SubmitButton>
    </form>
  );
}

function rotuloTipoConta(kind: string) {
  return (
    {
      banco: "Conta corrente",
      dinheiro: "Dinheiro",
      digital: "Conta digital",
      poupanca: "Poupança",
      outro: "Outra",
    }[kind] ?? kind
  );
}
