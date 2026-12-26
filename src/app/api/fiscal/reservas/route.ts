import { apiUser } from "@/lib/api-security";
import { canView } from "@/lib/roles";
import { buscarReservasParaVinculo } from "@/lib/fiscal/db";

/**
 * Busca dinâmica de reservas para o campo "Vincular a uma reserva" da emissão
 * de NFS-e. Exige sessão e permissão de visualização do módulo fiscal; a busca
 * é sempre escopada pelo company_id da sessão.
 */
export async function GET(request: Request) {
  const user = await apiUser(request);
  if (user instanceof Response) return user;
  if (!user) return Response.json({ error: "Não autenticado." }, { status: 401 });
  if (!canView(user.role, "fiscal")) return Response.json({ error: "Sem permissão." }, { status: 403 });

  const termo = new URL(request.url).searchParams.get("q") ?? "";
  if (termo.trim().length < 1) {
    return Response.json({ resultados: [] }, { headers: { "Cache-Control": "private, no-store" } });
  }
  const resultados = await buscarReservasParaVinculo(user.company_id, termo, 12);
  return Response.json(
    {
      resultados: resultados.map((r) => ({
        id: Number(r.id),
        number: String(r.number ?? ""),
        status: String(r.status ?? ""),
        event_date: r.event_date ?? null,
        delivery_at: r.delivery_at ?? null,
        pickup_at: r.pickup_at ?? null,
        total_cents: Number(r.total_cents ?? 0),
        customer_name: String(r.customer_name ?? ""),
        customer_doc: String(r.customer_doc ?? ""),
        notas_count: Number(r.notas_count ?? 0),
      })),
    },
    { headers: { "Cache-Control": "private, no-store" } },
  );
}
