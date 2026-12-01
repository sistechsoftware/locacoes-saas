"use client";
import { useState } from "react";

/**
 * Link recem-gerado do Comprovante Digital de Entrega.
 *
 * Como no link de assinatura, o token so existe legivel neste instante (no
 * banco fica o hash). O botao copia de uma vez e o WhatsApp ja leva a mensagem
 * pronta com o endereco da conferencia.
 */
export default function LinkEntrega({
  url,
  whatsapp,
  reserva,
}: {
  url: string;
  whatsapp: string | null;
  reserva: string;
}) {
  const [copiado, setCopiado] = useState(false);

  async function copiar() {
    try {
      await navigator.clipboard.writeText(url);
      setCopiado(true);
      setTimeout(() => setCopiado(false), 2500);
    } catch {
      setCopiado(false);
    }
  }

  return (
    <div className="rounded-xl border border-emerald-300 bg-emerald-50 p-3">
      <p className="text-sm font-bold text-emerald-900">Link do comprovante gerado</p>
      <p className="mt-0.5 text-xs text-emerald-800">
        Envie ao cliente para conferir e confirmar a entrega. Por segurança, o endereço completo não volta a aparecer
        nesta tela — se perder, gere outro link.
      </p>
      <input
        readOnly
        value={url}
        onFocus={(e) => e.currentTarget.select()}
        className="mt-2 w-full rounded-lg border border-emerald-300 bg-white px-2 py-2 text-xs"
      />
      <div className="mt-2 flex flex-wrap gap-2">
        <button
          type="button"
          onClick={copiar}
          className="rounded-xl bg-marca-600 px-3 py-2 text-sm font-semibold text-white"
        >
          {copiado ? "Copiado!" : "Copiar Link"}
        </button>
        {whatsapp && (
          <a
            href={`https://wa.me/55${whatsapp}?text=${encodeURIComponent(
              `Olá! Para conferir e confirmar o recebimento dos equipamentos da reserva ${reserva}, acesse: ${url}`,
            )}`}
            target="_blank"
            rel="noreferrer"
            className="rounded-xl border border-emerald-400 bg-white px-3 py-2 text-sm font-semibold text-emerald-800"
          >
            Enviar no WhatsApp
          </a>
        )}
      </div>
    </div>
  );
}
