import { all, scalar } from "@/lib/db";
import { requireModule } from "@/lib/auth";
import {
  RESERVATION_SELECT,
  contractSituationWhere,
  contractSituationsForReservations,
  itemsForReservations,
} from "@/lib/reservations";
import { CONTRACT_SITUATION, RESERVATION_STATUS } from "@/lib/domain";
import { getOperacao } from "@/lib/operacao-db";
import { statusReserva } from "@/lib/operacao";
import { addDays, dateBR, money, startOfWeek, today } from "@/lib/format";
import { Badge, Empty, LinkButton, PageHeader, StatusBadge } from "@/components/ui";
import { ListRow, Pagination, SearchForm, Tabs } from "@/components/List";
import { ReservationItems } from "@/components/ReservationItems";

export const dynamic = "force-dynamic";
const PER_PAGE = 20;

const PERIODOS = [
  { value: "todas", label: "Todas" },
  { value: "hoje", label: "Hoje" },
  { value: "semana", label: "Semana" },
  { value: "futuras", label: "Futuras" },
  { value: "passadas", label: "Passadas" },
];

const FILTROS_CONTRATO = [
  { value: "nao_gerado", label: "Sem contrato gerado" },
  { value: "aguardando", label: "Aguardando assinatura" },
  { value: "assinado", label: "Contrato assinado" },
];

export default async function ReservasPage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string; status?: string; periodo?: string; contrato?: string; page?: string }>;
}) {
  /* company_id vem SEMPRE do contexto autenticado; e a primeira condicao
     do `where` dinamico, para o filtro de empresa nunca ficar de fora. */
  const ctx = await requireModule("reservas");
  const cid = ctx.companyId;
  // status com a nomenclatura da empresa (fim da locação = retirada/devolução)
  const operacaoCfg = await getOperacao();
  const STATUS_RESERVA = statusReserva(operacaoCfg, RESERVATION_STATUS);
  const sp = await searchParams;
  const q = (sp.q ?? "").trim();
  // Sem parametro na URL, a tela ja abre filtrada pelas reservas confirmadas.
  // "Todos os status" envia status= vazio e mantem a lista sem filtro.
  const status = sp.status ?? "confirmada";
  const periodo = sp.periodo ?? "todas";
  const contratoRaw = sp.contrato ?? "";
  const contrato = FILTROS_CONTRATO.some((c) => c.value === contratoRaw) ? contratoRaw : "";
  const page = Math.max(1, Number(sp.page ?? 1));
  const d0 = today();

  const where: string[] = ["r.company_id = ?"];
  const params: any[] = [cid];

  if (q) {
    where.push("(r.number LIKE ? OR c.name LIKE ? OR r.address LIKE ? OR r.district LIKE ? OR c.phone LIKE ?)");
    const like = `%${q}%`;
    params.push(like, like, like, like, like);
  }
  if (status) {
    where.push("r.status = ?");
    params.push(status);
  }
  if (periodo === "hoje") {
    where.push("r.event_date = ?");
    params.push(d0);
  } else if (periodo === "semana") {
    where.push("r.event_date BETWEEN ? AND ?");
    params.push(startOfWeek(d0), addDays(startOfWeek(d0), 6));
  } else if (periodo === "futuras") {
    where.push("r.event_date >= ?");
    params.push(d0);
  } else if (periodo === "passadas") {
    where.push("r.event_date < ?");
    params.push(d0);
  }
  const situacaoContratoSql = contractSituationWhere(contrato);
  if (situacaoContratoSql) where.push(situacaoContratoSql);

  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const total = await scalar<number>(
    `SELECT COUNT(*) FROM reservations r JOIN customers c ON c.id = r.customer_id ${clause}`,
    params,
  );
  const rows = await all<any>(
    `${RESERVATION_SELECT} ${clause} ORDER BY r.event_date DESC, r.id DESC LIMIT ? OFFSET ?`,
    [...params, PER_PAGE, (page - 1) * PER_PAGE],
  );

  // itens e situacao do contrato de todas as reservas da pagina em lote,
  // nunca uma consulta por cartao
  const idsDaPagina = rows.map((r) => r.id);
  const [itensPorReserva, situacaoPorReserva] = await Promise.all([
    itemsForReservations(idsDaPagina, cid),
    contractSituationsForReservations(idsDaPagina, cid),
  ]);

  const base = `/reservas?${new URLSearchParams({
    ...(q ? { q } : {}),
    ...(status ? { status } : {}),
    ...(contrato ? { contrato } : {}),
  }).toString()}`;

  return (
    <div className="space-y-4">
      <PageHeader
        title="Reservas"
        subtitle={`${total} reserva(s)`}
        action={<LinkButton href="/reservas/nova" variant="primario">+ Nova Reserva</LinkButton>}
      />

      <SearchForm action="/reservas" placeholder="LIMA-001, cliente, endereço…" defaultValue={q} inlineButton>
        {/* min-w-0: dentro do flex do SearchForm, deixa o select encolher no
            celular sem empurrar o campo de busca para fora da tela */}
        <select name="status" defaultValue={status} className="campo min-w-[9rem] basis-36 sm:w-auto">
          <option value="">Todos os status</option>
          {STATUS_RESERVA.map((s) => (
            <option key={s.value} value={s.value}>
              {s.label}
            </option>
          ))}
        </select>
        <select name="contrato" defaultValue={contrato} className="campo min-w-[10rem] basis-40 sm:w-auto">
          <option value="">Todos os contratos</option>
          {FILTROS_CONTRATO.map((c) => (
            <option key={c.value} value={c.value}>
              {c.label}
            </option>
          ))}
        </select>
      </SearchForm>

      <Tabs items={PERIODOS} current={periodo} base={base} param="periodo" />

      {rows.length === 0 ? (
        <Empty>Nenhuma reserva encontrada.</Empty>
      ) : (
        <div className="space-y-2">
          {rows.map((r) => {
            const saldo = r.total_cents - r.paid_cents;
            return (
              <ListRow
                key={r.id}
                href={`/reservas/${r.id}`}
                badges={
                  <>
                    <StatusBadge defs={STATUS_RESERVA} value={r.status} compact />
                    <StatusBadge defs={CONTRACT_SITUATION} value={situacaoPorReserva.get(r.id) ?? "nao_gerado"} compact />
                    {saldo > 0 && r.status !== "cancelada" && (
                      <Badge tone="vermelho" compact>
                        Saldo {money(saldo)}
                      </Badge>
                    )}
                    {saldo <= 0 && r.total_cents > 0 && (
                      <Badge tone="verde" compact>
                        Pago
                      </Badge>
                    )}
                  </>
                }
                title={`${r.number} - ${r.customer_name}`}
                subtitle={`${dateBR(r.event_date)}${r.event_time ? ` às ${r.event_time}` : ""}`}
                meta={[r.address, r.district].filter(Boolean).join(", ")}
                right={<p className="text-sm font-bold">{money(r.total_cents)}</p>}
                body={<ReservationItems items={itensPorReserva.get(r.id) ?? []} />}
              />
            );
          })}
        </div>
      )}

      <Pagination
        page={page}
        total={total}
        perPage={PER_PAGE}
        build={(p) =>
          `/reservas?${new URLSearchParams({
            ...(q ? { q } : {}),
            ...(status ? { status } : {}),
            ...(contrato ? { contrato } : {}),
            periodo,
            page: String(p),
          }).toString()}`
        }
      />
    </div>
  );
}
