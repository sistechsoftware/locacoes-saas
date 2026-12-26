import { Fragment } from "react";
import { notFound } from "next/navigation";
import type { Metadata } from "next";
import Link from "next/link";
import { one } from "@/lib/db";
import { companyContext, requireModule } from "@/lib/auth";
import { getSettings } from "@/lib/settings";
import { getOperacao } from "@/lib/operacao-db";
import { rotuloOu } from "@/lib/operacao";
import { quoteItems } from "@/lib/reservations";
import { QUOTE_STATUS, statusLabel } from "@/lib/domain";
import { dateBR, dateUtcBR, docBR, money, phoneBR, timeBR } from "@/lib/format";
import {
  itemFinanceiro,
  linhasServicoDocumento,
  resumoFinanceiroDocumento,
} from "@/lib/documento-financeiro";
import { rotuloExtensao } from "@/lib/hora-extra";
import PrintButton from "@/app/(app)/contratos/[id]/PrintButton";

export const dynamic = "force-dynamic";

/** Consulta unica usada tanto pelo titulo quanto pelo documento. */
async function carregar(id: number, companyId: number) {
  return await one<any>(
    `SELECT qt.*, c.name AS customer_name, c.doc AS customer_doc, c.phone AS customer_phone,
            c.whatsapp AS customer_whatsapp, c.email AS customer_email, c.address AS customer_address,
            c.district AS customer_district, c.city AS customer_city
       FROM quotes qt JOIN customers c ON c.id = qt.customer_id WHERE qt.id = ? AND qt.company_id = ?`,
    [id, companyId],
  );
}

/**
 * O navegador usa o titulo da pagina como nome do arquivo ao salvar em PDF,
 * entao ele ja sai como Orcamento-ORC-001-Joao-Silva.
 */
export async function generateMetadata({ params }: { params: Promise<{ id: string }> }): Promise<Metadata> {
  const { id } = await params;
  /* O titulo vaza dados se a consulta nao for escopada: sem contexto de empresa
     (fora de request / sessao expirada) devolve o titulo generico. */
  const ctx = await companyContext();
  const q = ctx ? await carregar(Number(id), ctx.companyId) : null;
  if (!q) return { title: "Orçamento" };
  return { title: `Orçamento-${sanitizar(q.number)}-${sanitizar(q.customer_name)}` };
}

/** Tira acentos e simbolos que atrapalham o nome do arquivo. */
function sanitizar(texto: string | null | undefined): string {
  return (texto ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-zA-Z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
}

export default async function OrcamentoImprimirPage({ params }: { params: Promise<{ id: string }> }) {
  // mesma permissao da tela do orcamento: sem sessao nao ha documento
  const ctx = await requireModule("orcamentos");
  const { id } = await params;
  const q = await carregar(Number(id), ctx.companyId);
  if (!q) notFound();

  const [itens, s, operacao] = await Promise.all([quoteItems(q.id), getSettings(), getOperacao()]);

  const enderecoEmpresa = [s.company_address, s.company_city].filter(Boolean).join(" - ");
  const enderecoCliente = [q.customer_address, q.customer_district, q.customer_city].filter(Boolean).join(", ");
  const enderecoEvento = [q.address, q.district, q.city].filter(Boolean).join(", ");
  const contatoEmpresa = [phoneBR(s.company_phone), s.company_email].filter(Boolean).join(" - ");

  // linhas de servico so aparecem quando tem valor; composicao financeira
  // compartilhada com o PDF da reserva (lib/documento-financeiro)
  const servicos = linhasServicoDocumento(q, {
    frete: `Frete (${operacao.rotulos.operacao_inicio.toLowerCase()} e ${operacao.rotulos.operacao_fim.toLowerCase()})`,
    extensao: `Extensão de retirada ${rotuloExtensao(q.extension_minutes)}`,
  });
  const resumo = resumoFinanceiroDocumento(q, itens);

  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <div className="nao-imprimir flex flex-wrap items-center justify-between gap-2">
        <Link href={`/orcamentos/${q.id}`} className="text-sm font-semibold text-marca-600">
          Voltar ao Orçamento
        </Link>
        <PrintButton />
      </div>

      <article className="cartao imprimivel bg-white p-6 text-tinta-900 sm:p-10">
        {/* cabecalho */}
        <header className="flex flex-wrap items-start justify-between gap-4 border-b-2 border-marca-600 pb-4">
          <div className="flex items-center gap-3">
            {s.company_logo ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={s.company_logo} alt="" className="h-16 w-16 rounded-xl object-contain" />
            ) : null}
            <div>
              <p className="text-lg font-black leading-tight text-marca-600">{s.company_name}</p>
              {s.company_doc && <p className="text-xs text-stone-600">CNPJ/CPF: {docBR(s.company_doc)}</p>}
              {contatoEmpresa && <p className="text-xs text-stone-600">{contatoEmpresa}</p>}
              {enderecoEmpresa && <p className="text-xs text-stone-600">{enderecoEmpresa}</p>}
            </div>
          </div>
          <div className="text-right">
            <p className="text-xs font-bold uppercase tracking-wide text-stone-500">Orçamento</p>
            <p className="text-xl font-black text-marca-600">{q.number}</p>
            <p className="text-xs text-stone-600">Emitido em {dateUtcBR(q.created_at)}</p>
            {q.valid_until && <p className="text-xs text-stone-600">Válido até {dateBR(q.valid_until)}</p>}
            <p className="text-xs text-stone-600">Status: {statusLabel(QUOTE_STATUS, q.status)}</p>
          </div>
        </header>

        {/* cliente */}
        <section className="mt-5">
          <h2 className="mb-1.5 text-xs font-bold uppercase tracking-wide text-marca-600">Cliente</h2>
          <div className="rounded-lg bg-nuvem-100 px-3 py-2.5 text-sm">
            <p className="font-bold">{q.customer_name}</p>
            {q.customer_doc && <p className="text-stone-700">CPF/CNPJ: {docBR(q.customer_doc)}</p>}
            {q.customer_phone && <p className="text-stone-700">Telefone: {phoneBR(q.customer_phone)}</p>}
            {q.customer_whatsapp && q.customer_whatsapp !== q.customer_phone && (
              <p className="text-stone-700">WhatsApp: {phoneBR(q.customer_whatsapp)}</p>
            )}
            {q.customer_email && <p className="text-stone-700">E-mail: {q.customer_email}</p>}
            {enderecoCliente && <p className="text-stone-700">Endereço: {enderecoCliente}</p>}
          </div>
        </section>

        {/* evento */}
        {(q.event_date || enderecoEvento || q.delivery_at || q.pickup_at) && (
          <section className="mt-4">
            <h2 className="mb-1.5 text-xs font-bold uppercase tracking-wide text-marca-600">
              {operacao.vis.evento ? "Evento" : "Locação"}
            </h2>
            <div className="rounded-lg bg-nuvem-100 px-3 py-2.5 text-sm text-stone-700">
              {operacao.vis.evento && q.event_date && (
                <p>
                  {operacao.rotulos.evento}: <b className="text-tinta-900">{dateBR(q.event_date)}</b>
                  {q.event_time ? ` às ${q.event_time}` : ""}
                </p>
              )}
              {q.delivery_at && (
                <p>
                  {rotuloOu(operacao, "inicio", "Entrega prevista")}: {dateBR(q.delivery_at)} {timeBR(q.delivery_at)}
                </p>
              )}
              {q.pickup_at && (
                <p>
                  {rotuloOu(operacao, "fim", "Retirada prevista")}: {dateBR(q.pickup_at)} {timeBR(q.pickup_at)}
                </p>
              )}
              {operacao.vis.endereco && enderecoEvento && <p>Local: {enderecoEvento}</p>}
            </div>
          </section>
        )}

        {/* itens */}
        <section className="mt-5">
          <h2 className="mb-1.5 text-xs font-bold uppercase tracking-wide text-marca-600">Itens</h2>
          <div className="scroll-x">
            <table className="w-full border-collapse text-sm">
              <thead>
                <tr className="bg-marca-600 text-white">
                  <th className="px-2 py-2 text-left font-semibold">Descrição</th>
                  <th className="w-16 px-2 py-2 text-right font-semibold">Qtd</th>
                  <th className="w-28 px-2 py-2 text-right font-semibold">Valor un.</th>
                  <th className="w-28 px-2 py-2 text-right font-semibold">Subtotal</th>
                </tr>
              </thead>
              <tbody>
                {itens.map((i: any) => {
                  const fin = itemFinanceiro(i);
                  return (
                    <Fragment key={i.id}>
                      <tr className={fin.temDesconto ? "" : "border-b border-nuvem-200"}>
                        <td className="px-2 py-2">
                          {i.product_name}
                          {i.pricing_mode === "diaria" && i.period_qty > 1 ? ` · ${i.period_qty} diárias` : ""}
                        </td>
                        <td className="px-2 py-2 text-right">{i.qty}</td>
                        <td className="px-2 py-2 text-right">{money(i.unit_price_cents)}</td>
                        <td className="px-2 py-2 text-right font-semibold">{money(fin.valorFinalCents)}</td>
                      </tr>
                      {fin.temDesconto && (
                        <tr className="border-b border-nuvem-200 bg-nuvem-100/60 text-xs text-stone-600">
                          <td className="px-2 pb-2 pt-0" colSpan={4}>
                            <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-0.5 text-right">
                              <span>
                                Valor original: <b className="font-semibold text-tinta-900">{money(fin.valorOriginalCents)}</b>
                              </span>
                              <span>
                                Desconto: <b className="font-semibold text-emerald-700">- {fin.descontoRotulo}</b>
                              </span>
                              <span>
                                Valor final: <b className="font-semibold text-tinta-900">{money(fin.valorFinalCents)}</b>
                              </span>
                            </div>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
                {servicos.map((l) => (
                  <tr key={l.rotulo} className="border-b border-nuvem-200">
                    <td className="px-2 py-2" colSpan={3}>
                      {l.rotulo}
                    </td>
                    <td className="px-2 py-2 text-right font-semibold">{money(l.valor)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        {/* totais */}
        <section className="mt-4 flex justify-end">
          <div className="w-full max-w-xs text-sm">
            {resumo.temDescontoGeral && (
              <>
                <Linha rotulo="Subtotal" valor={money(resumo.subtotalCents)} />
                {resumo.temDescontoItens && (
                  <p className="border-b border-nuvem-200 py-1 text-right text-[0.7rem] text-stone-500">
                    Descontos dos itens já aplicados no subtotal
                  </p>
                )}
                <Linha rotulo="Desconto geral" valor={`- ${resumo.descontoGeralRotulo}`} />
              </>
            )}
            <div className="mt-1 flex items-center justify-between rounded-lg bg-marca-600 px-3 py-2.5 text-white">
              <span className="text-xs font-bold uppercase tracking-wide">Total do Orçamento</span>
              <span className="text-lg font-black">{money(resumo.totalCents)}</span>
            </div>
          </div>
        </section>

        {/* pagamento */}
        {(s.pix_key || s.bank_info) && (
          <section className="mt-5">
            <h2 className="mb-1.5 text-xs font-bold uppercase tracking-wide text-marca-600">Condições de Pagamento</h2>
            <div className="rounded-lg bg-nuvem-100 px-3 py-2.5 text-sm text-stone-700">
              {s.pix_key && (
                <p>
                  Pix: <b className="text-tinta-900">{s.pix_key}</b>
                </p>
              )}
              {s.bank_info && <p className="whitespace-pre-wrap">{s.bank_info}</p>}
            </div>
          </section>
        )}

        {/* observacoes */}
        {q.notes && (
          <section className="mt-4">
            <h2 className="mb-1.5 text-xs font-bold uppercase tracking-wide text-marca-600">Observações</h2>
            <p className="whitespace-pre-wrap rounded-lg bg-nuvem-100 px-3 py-2.5 text-sm text-stone-700">{q.notes}</p>
          </section>
        )}

        <footer className="mt-6 border-t border-nuvem-300 pt-3 text-center text-xs text-stone-500">
          <p className="font-semibold text-tinta-900">{s.company_name}</p>
          {contatoEmpresa && <p>{contatoEmpresa}</p>}
        </footer>
      </article>
    </div>
  );
}

function Linha({ rotulo, valor }: { rotulo: string; valor: string }) {
  return (
    <div className="flex items-center justify-between border-b border-nuvem-200 py-1.5">
      <span className="text-stone-600">{rotulo}</span>
      <span className="font-medium">{valor}</span>
    </div>
  );
}
