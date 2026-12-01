import { notFound } from "next/navigation";
import {
  comprovantePorToken,
  estadoDoComprovante,
  ESTADO_ENTREGA,
  fotosDoComprovante,
  itensDoComprovante,
  marcarVisualizado,
  OPCOES_ENTREGA,
} from "@/lib/delivery-receipt";
import { settingsDaEmpresa } from "@/lib/settings";
import { dateBR, dateTimeBR } from "@/lib/format";
import { Alerta } from "@/components/ui";
import CabecalhoContrato from "@/components/CabecalhoContrato";
import { rotaLogoPublica } from "@/lib/email-identidade";
import PainelEntrega from "./PainelEntrega";

export const dynamic = "force-dynamic";

/**
 * Pagina publica do Comprovante Digital de Entrega.
 *
 * Fora do grupo autenticado: o cliente abre pelo WhatsApp, no celular, sem
 * criar conta. O token da URL resolve SOMENTE este comprovante — nenhuma
 * informacao financeira, interna ou de outra reserva/empresa chega aqui.
 */
export default async function EntregaPage({
  params,
  searchParams,
}: {
  params: Promise<{ token: string }>;
  searchParams: Promise<{ erro?: string; ok?: string }>;
}) {
  const { token } = await params;
  const { erro, ok } = await searchParams;

  const registro = await comprovantePorToken(token);
  if (!registro) notFound();

  const [s, itens, fotos] = await Promise.all([
    settingsDaEmpresa(registro.company_id),
    itensDoComprovante(registro.id, registro.company_id),
    fotosDoComprovante(registro.id, registro.company_id),
  ]);

  // "Aguardando confirmacao" = o cliente ja abriu o link, mas ainda nao aceitou
  const atual = registro.status === "pendente" ? await marcarVisualizado(registro) : registro;
  const confirmado = atual.status === "confirmado";
  const expirado =
    !confirmado &&
    !!atual.expires_at &&
    new Date().toISOString().slice(0, 19).replace("T", " ") > String(atual.expires_at).slice(0, 19);
  const opcao = OPCOES_ENTREGA.find((o) => o.value === atual.outcome);

  return (
    <main className="mx-auto min-h-dvh max-w-2xl bg-nuvem-50 px-4 py-6 sm:py-10">
      <CabecalhoContrato
        className="mb-4"
        nome={s.company_name}
        subtitulo="Comprovante Digital de Entrega"
        logo={rotaLogoPublica(s.company_logo)}
        doc={s.company_doc}
        telefone={s.company_phone}
        endereco={s.company_address}
        cidade={s.company_city}
      />

      <section className="cartao mb-4 p-4">
        <dl className="space-y-1 text-sm">
          <div className="flex justify-between gap-3">
            <dt className="text-stone-500">Reserva</dt>
            <dd className="text-right font-semibold text-tinta-900">{registro.reservation_number}</dd>
          </div>
          <div className="flex justify-between gap-3">
            <dt className="text-stone-500">Cliente</dt>
            <dd className="text-right font-semibold text-tinta-900">{registro.customer_name}</dd>
          </div>
          {registro.event_date && (
            <div className="flex justify-between gap-3">
              <dt className="text-stone-500">Data prevista da locação</dt>
              <dd className="text-right font-semibold text-tinta-900">{dateBR(registro.event_date)}</dd>
            </div>
          )}
          <div className="flex justify-between gap-3">
            <dt className="text-stone-500">Documento</dt>
            <dd className="text-right text-tinta-900">nº {String(registro.id).padStart(6, "0")}</dd>
          </div>
        </dl>
      </section>

      {erro && <Alerta tone="vermelho">{erro}</Alerta>}
      {ok && <Alerta tone="verde">Recebimento confirmado. Obrigado!</Alerta>}

      <section className="cartao mb-4 p-4">
        <h2 className="mb-2 text-sm font-bold uppercase tracking-wide text-stone-500">
          Equipamentos para conferência
        </h2>
        {itens.length === 0 ? (
          <p className="text-sm text-stone-500">Nenhum equipamento registrado neste comprovante.</p>
        ) : (
          <ul className="divide-y divide-nuvem-200">
            {itens.map((i) => (
              <li key={i.id} className="flex items-center justify-between gap-3 py-2 text-sm">
                <span className="min-w-0 font-medium text-tinta-900">{i.product_name}</span>
                <span className="shrink-0 font-bold text-tinta-900">{i.qty} un.</span>
              </li>
            ))}
          </ul>
        )}
        <p className="mt-2 text-xs text-stone-500">
          As quantidades acima são exatamente as da reserva — kits aparecem abertos nos seus componentes.
        </p>
      </section>

      {confirmado ? (
        <section className="cartao mb-4 space-y-3 p-4">
          <div>
            <h2 className="text-sm font-bold uppercase tracking-wide text-stone-500">Entrega confirmada</h2>
            <p className="mt-1 text-sm font-semibold text-tinta-900">
              {ESTADO_ENTREGA[estadoDoComprovante(atual)]}
            </p>
          </div>
          <dl className="space-y-1 text-sm">
            <div className="flex justify-between gap-3">
              <dt className="text-stone-500">Recebido por</dt>
              <dd className="text-right font-semibold text-tinta-900">{atual.receiver_name}</dd>
            </div>
            <div className="flex justify-between gap-3">
              <dt className="text-stone-500">Data e horário</dt>
              <dd className="text-right text-tinta-900">{dateTimeBR(atual.confirmed_at)}</dd>
            </div>
            <div className="flex justify-between gap-3">
              <dt className="text-stone-500">Opção registrada</dt>
              <dd className="text-right text-tinta-900">{opcao?.label ?? "-"}</dd>
            </div>
          </dl>
          {atual.notes && (
            <div>
              <p className="text-xs font-bold uppercase tracking-wide text-stone-500">Observações</p>
              <p className="whitespace-pre-line text-sm text-tinta-800">{atual.notes}</p>
            </div>
          )}
          {fotos.length > 0 && (
            <div>
              <p className="mb-1 text-xs font-bold uppercase tracking-wide text-stone-500">Fotos</p>
              <div className="flex flex-wrap gap-2">
                {fotos.map((f) => (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    key={f.file_id}
                    src={`/api/entrega/${encodeURIComponent(token)}/fotos/${f.file_id}`}
                    alt="Foto da entrega"
                    className="h-24 w-24 rounded-xl border border-nuvem-300 object-cover"
                  />
                ))}
              </div>
            </div>
          )}
          {atual.document_hash && (
            <p className="break-all text-[0.65rem] text-stone-400">
              Identificador do documento: {String(atual.document_hash).slice(0, 32)}
            </p>
          )}
        </section>
      ) : expirado ? (
        <section className="cartao p-4 text-center">
          <p className="text-sm font-semibold text-tinta-900">Este link expirou.</p>
          <p className="mt-1 text-sm text-stone-600">Peça um novo link à locadora para confirmar a entrega.</p>
        </section>
      ) : (
        <PainelEntrega token={token} />
      )}

      <footer className="mt-6 text-center text-xs text-stone-500">
        {s.company_name}
        {s.company_phone ? ` · ${s.company_phone}` : ""}
      </footer>
    </main>
  );
}
