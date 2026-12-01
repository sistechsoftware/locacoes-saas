"use server";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { one } from "@/lib/db";
import { requireModuleEdit } from "@/lib/auth";
import { logAction } from "@/lib/audit";
import { gerarComprovanteEntrega } from "@/lib/delivery-receipt";

/**
 * Acao "Registrar entrega" da tela da reserva.
 *
 * Cria o comprovante digital (documento independente do contrato) e devolve o
 * link exclusivo do cliente UMA vez, na URL, para o operador copiar/enviar.
 * No banco fica apenas o hash do token.
 */
export async function registrarEntregaAction(fd: FormData) {
  const { user, companyId } = await requireModuleEdit("reservas");
  const reservationId = Number(fd.get("reservation_id"));
  const reserva = await one<{ id: number; number: string }>(
    `SELECT id, number FROM reservations WHERE id = ? AND company_id = ?`,
    [reservationId, companyId],
  );
  if (!reserva) redirect("/reservas");

  const r = await gerarComprovanteEntrega(reservationId, user.id, companyId);
  if (!r.ok) {
    redirect(`/reservas/${reservationId}?erro=${encodeURIComponent(r.erro)}#comprovante-entrega`);
  }
  await logAction(
    user,
    "criar",
    "reserva",
    reservationId,
    `${user.name} gerou o comprovante digital de entrega da reserva ${reserva.number}`,
  );
  revalidatePath(`/reservas/${reservationId}`);
  redirect(
    `/reservas/${reservationId}?entrega_token=${encodeURIComponent(r.token)}#comprovante-entrega`,
  );
}
