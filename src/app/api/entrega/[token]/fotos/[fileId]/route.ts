import { one } from "@/lib/db";
import { getFile } from "@/lib/uploads";
import { comprovantePorToken } from "@/lib/delivery-receipt";

/**
 * Foto anexada ao comprovante de entrega, servida para a pagina PUBLICA.
 *
 * A rota /api/arquivo exige sessao — o cliente que confere a entrega nao tem
 * login. Aqui o token do comprovante e a autorizacao: o arquivo so sai se
 * estiver vinculado ao comprovante do token, na mesma empresa, com o mesmo
 * mime aceito no upload. Nenhum outro arquivo do sistema e alcancavel.
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ token: string; fileId: string }> },
) {
  const { token, fileId } = await params;
  if (!/^[0-9a-f]{32}$/.test(fileId)) return new Response("Not found", { status: 404 });

  const registro = await comprovantePorToken(token);
  if (!registro) return new Response("Not found", { status: 404 });

  const vinculo = await one<{ id: number }>(
    `SELECT id FROM delivery_receipt_photos WHERE receipt_id = ? AND file_id = ? AND company_id = ?`,
    [registro.id, fileId, registro.company_id],
  );
  if (!vinculo) return new Response("Not found", { status: 404 });

  const file = await getFile(fileId);
  if (!file) return new Response("Not found", { status: 404 });

  const corpo = file.data.buffer.slice(
    file.data.byteOffset,
    file.data.byteOffset + file.data.byteLength,
  ) as ArrayBuffer;
  return new Response(corpo, {
    headers: {
      "Content-Type": file.mime,
      "Content-Length": String(corpo.byteLength),
      // prova de entrega: nao deve ser indexada nem guardada em cache publico
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
