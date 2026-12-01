import Link from "next/link";
import { notFound } from "next/navigation";
import { requireModule } from "@/lib/auth";
import {
  comprovantePorId,
  estadoDoComprovante,
  ESTADO_ENTREGA,
  expiracaoLegivel,
  fotosDoComprovante,
  itensDoComprovante,
  OPCOES_ENTREGA,
} from "@/lib/delivery-receipt";
import { dateBR, dateTimeBR } from "@/lib/format";
import { PageHeader, Row, Section, Stat } from "@/components/ui";
import PrintButton from "../../contratos/[id]/PrintButton";

export const dynamic = "force-dynamic";

/**
 * Comprovante Digital de Entrega — visao interna (reserva > Registrar entrega).
 *
 * Depois de confirmado, nada aqui e editavel: o documento e prova do que o
 * cliente declarou no momento da entrega. Correcoes futuras entram como novo
 * registro (coluna supersedes_id), preservando este.
 */
export default async function ComprovanteEntregaPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await requireModule("reservas");
  const { id } = await params;
  const c = await comprovantePorId(Number(id), ctx.companyId);
  if (!c) notFound();

  const [itens, fotos] = await Promise.all([
    itensDoComprovante(c.id, ctx.companyId),
    fotosDoComprovante(c.id, ctx.companyId),
  ]);
  const estado = estadoDoComprovante(c);
  const opcao = OPCOES_ENTREGA.find((o) => o.value === c.outcome);
  const expira = expiracaoLegivel(c);

  return (
    <div className="space-y-4">
      <div className="nao-imprimir space-y-4">
        <PageHeader
          title={`Comprovante de entrega nº ${String(c.id).padStart(6, "0")}`}
          subtitle={`Reserva ${c.reservation_number} · ${c.customer_name}`}
          action={
            <>
              {c.status === "confirmado" && <PrintButton />}
              <Link
                href={`/reservas/${c.reservation_id}`}
                className="inline-flex items-center rounded-xl border border-nuvem-300 bg-white px-4 py-2.5 text-sm font-semibold"
              >
                Ver reserva
              </Link>
            </>
          }
        />

        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
          <Stat label="Situação" value={ESTADO_ENTREGA[estado]} />
          <Stat label="Equipamentos" value={String(itens.length)} />
          <Stat label="Fotos" value={String(fotos.length)} />
          <Stat label="Validade do link" value={expira ? dateBR(expira) : "sem prazo"} />
        </div>
      </div>

      <Section title="Registro">
        <Row label="Reserva" value={c.reservation_number} />
        <Row label="Cliente" value={c.customer_name} />
        <Row label="Documento" value={`nº ${String(c.id).padStart(6, "0")}`} />
        <Row label="Criado em" value={dateTimeBR(c.created_at)} />
        {c.status === "confirmado" ? (
          <>
            <Row label="Recebido por" value={c.receiver_name ?? "-"} />
            <Row label="Data e horário da confirmação" value={dateTimeBR(c.confirmed_at)} />
            <Row label="Opção declarada" value={opcao?.label ?? "-"} />
            <Row label="Observações" value={c.notes || "-"} />
            {c.document_hash && <Row label="Integridade (hash)" value={<span className="break-all text-xs">{c.document_hash}</span>} />}
          </>
        ) : (
          <Row label="Situação" value={ESTADO_ENTREGA[estado]} />
        )}
      </Section>

      <Section title={`Equipamentos (${itens.length})`}>
        {itens.length === 0 ? (
          <p className="text-sm text-stone-500">Nenhum equipamento registrado.</p>
        ) : (
          <ul className="divide-y divide-nuvem-200">
            {itens.map((i) => (
              <li key={i.id} className="flex items-center justify-between py-2 text-sm">
                <span className="font-medium text-tinta-900">{i.product_name}</span>
                <span className="font-bold text-tinta-900">{i.qty} un.</span>
              </li>
            ))}
          </ul>
        )}
        <p className="mt-2 text-xs text-stone-500">
          Retrato da reserva no momento em que o comprovante foi gerado — kits aparecem abertos nos componentes.
        </p>
      </Section>

      {fotos.length > 0 && (
        <Section title={`Fotos (${fotos.length})`}>
          <div className="flex flex-wrap gap-2">
            {fotos.map((f) => (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                key={f.id}
                src={`/api/arquivo/${f.file_id}`}
                alt="Foto anexada ao comprovante"
                className="h-32 w-32 rounded-xl border border-nuvem-300 object-cover"
              />
            ))}
          </div>
        </Section>
      )}
    </div>
  );
}
