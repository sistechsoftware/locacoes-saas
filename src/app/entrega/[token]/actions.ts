"use server";
import { redirect } from "next/navigation";
import { headers } from "next/headers";
import { confirmarEntrega, type OpcaoEntrega } from "@/lib/delivery-receipt";

/**
 * Confirmacao do cliente na pagina publica do comprovante.
 *
 * A pagina nao exige login: o token da URL e o unico segredo. Toda regra e
 * revalidada no servidor (opcao obrigatoria, nome, declaracao de recebimento,
 * descricao quando ha divergencia/avaria, validade e confirmacao unica).
 */
export async function confirmarEntregaAction(fd: FormData) {
  const token = String(fd.get("token") ?? "");
  const cabecalhos = await headers();
  const ip =
    cabecalhos.get("cf-connecting-ip") ??
    cabecalhos.get("x-forwarded-for")?.split(",")[0]?.trim() ??
    null;

  const fotos: File[] = [];
  for (const item of fd.getAll("fotos")) {
    if (item instanceof File && item.size > 0) fotos.push(item);
  }

  const r = await confirmarEntrega(
    token,
    {
      opcao: String(fd.get("opcao") ?? "") as OpcaoEntrega,
      nome: String(fd.get("nome") ?? ""),
      observacao: String(fd.get("observacao") ?? ""),
      aceite: fd.get("aceite") === "1",
      fotos,
    },
    { ip, userAgent: cabecalhos.get("user-agent") },
  );

  const destino = `/entrega/${encodeURIComponent(token)}`;
  if (r.erro) redirect(`${destino}?erro=${encodeURIComponent(r.erro)}`);
  redirect(`${destino}?ok=1`);
}
