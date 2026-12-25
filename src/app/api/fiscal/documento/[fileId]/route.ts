import { apiUser } from "@/lib/api-security";
import { canView } from "@/lib/roles";
import { obterArquivoFiscal } from "@/lib/fiscal/db";

/**
 * Download de documento fiscal (XML/DANFSe) por sessão.
 *
 * Barreiras:
 *  1. sessão válida + assinatura + CSRF via apiUser;
 *  2. papel precisa poder VER o módulo fiscal;
 *  3. o arquivo TEM que pertencer à empresa da sessão (outra empresa = 404);
 *  4. resposta sempre com Cache-Control no-store e tipo declarado.
 */
export async function GET(request: Request, { params }: { params: Promise<{ fileId: string }> }) {
  const user = await apiUser(request);
  if (user instanceof Response) return user;
  if (!user) return new Response("Não autenticado.", { status: 401 });
  if (!canView(user.role, "fiscal")) return new Response("Not found", { status: 404 });

  const { fileId } = await params;
  if (!/^[0-9a-f]{32}$/.test(fileId)) return new Response("Not found", { status: 404 });

  const arquivo = await obterArquivoFiscal(user.company_id, fileId);
  if (!arquivo) return new Response("Not found", { status: 404 });

  const extensao = arquivo.kind === "danfse" ? "pdf" : "xml";
  const nome = `fiscal-${arquivo.kind}-${fileId.slice(0, 8)}.${extensao}`;
  const download = new URL(request.url).searchParams.has("download");
  const corpo = arquivo.data.buffer.slice(
    arquivo.data.byteOffset,
    arquivo.data.byteOffset + arquivo.data.byteLength,
  ) as ArrayBuffer;
  return new Response(corpo, {
    headers: {
      "Content-Type": arquivo.mime,
      "Content-Length": String(corpo.byteLength),
      "Content-Disposition": `${download ? "attachment" : "inline"}; filename="${nome}"`,
      "Cache-Control": "private, no-store",
    },
  });
}
