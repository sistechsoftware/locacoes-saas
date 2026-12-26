import { apiUser } from "@/lib/api-security";
import { canView } from "@/lib/roles";
import { prefillReservaParaEmissao } from "@/lib/fiscal/db";

/**
 * Pré-preenchimento da NFS-e a partir de uma reserva. Devolve tomador, itens,
 * componentes de valor, descrição e notas já vinculadas, sempre da empresa da
 * sessão (reserva de outra empresa = 404).
 */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await apiUser(request);
  if (user instanceof Response) return user;
  if (!user) return Response.json({ error: "Não autenticado." }, { status: 401 });
  if (!canView(user.role, "fiscal")) return Response.json({ error: "Sem permissão." }, { status: 403 });

  const { id } = await params;
  const reservaId = Number(id);
  if (!Number.isInteger(reservaId) || reservaId <= 0) {
    return Response.json({ error: "Reserva inválida." }, { status: 400 });
  }
  const prefill = await prefillReservaParaEmissao(user.company_id, reservaId);
  if (!prefill) return Response.json({ error: "Reserva não encontrada." }, { status: 404 });
  return Response.json(prefill, { headers: { "Cache-Control": "private, no-store" } });
}
