"use client";
import { useState } from "react";
import { DECLARACAO_ENTREGA, OPCOES_ENTREGA } from "@/lib/entrega-textos";
import { SubmitButton } from "@/components/SubmitButton";
import { confirmarEntregaAction } from "./actions";

/**
 * Conferencia do cliente na pagina publica.
 *
 * Nao exige conta nem login. O cliente escolhe UMA das tres opcoes (nao ha
 * opcao "pre-marcada" nem obrigacao de dizer que esta tudo certo), informa o
 * nome de quem recebeu, pode descrever divergencias/avarias e anexar fotos.
 */
export default function PainelEntrega({ token }: { token: string }) {
  const [opcao, setOpcao] = useState<string>("");
  const exigeDescricao = opcao !== "" && opcao !== "sem_divergencia";

  return (
    <form action={confirmarEntregaAction} className="cartao space-y-4 p-4">
      <input type="hidden" name="token" value={token} />
      <div>
        <h2 className="text-sm font-bold uppercase tracking-wide text-stone-500">Confirmar recebimento</h2>
        <p className="mt-1 rounded-xl bg-nuvem-100 px-3 py-2 text-xs leading-relaxed text-stone-600">
          {DECLARACAO_ENTREGA}
        </p>
      </div>

      <fieldset className="space-y-2">
        <legend className="rotulo">Como foi a entrega?</legend>
        {OPCOES_ENTREGA.map((o) => (
          <label
            key={o.value}
            className="flex cursor-pointer items-start gap-2 rounded-xl border border-nuvem-300 px-3 py-2.5 text-sm has-[:checked]:border-marca-400 has-[:checked]:bg-marca-50"
          >
            <input
              type="radio"
              name="opcao"
              value={o.value}
              required
              checked={opcao === o.value}
              onChange={() => setOpcao(o.value)}
              className="mt-0.5 h-4 w-4"
            />
            <span>{o.label}</span>
          </label>
        ))}
      </fieldset>

      <label className="block">
        <span className="rotulo">Nome completo de quem recebeu</span>
        <input name="nome" className="campo" maxLength={120} required autoComplete="name" />
      </label>

      <label className="block">
        <span className="rotulo">
          Observações {exigeDescricao ? "(descreva a divergência ou avaria)" : "(opcional)"}
        </span>
        <textarea
          name="observacao"
          rows={3}
          maxLength={4000}
          required={exigeDescricao}
          placeholder={exigeDescricao ? "Ex.: faltaram 2 cadeiras; 1 mesa com canto quebrado" : ""}
          className="campo"
        />
      </label>

      <label className="block">
        <span className="rotulo">Fotos (opcional, até 5)</span>
        <input
          name="fotos"
          type="file"
          accept="image/jpeg,image/png,image/webp,image/gif"
          multiple
          capture="environment"
          className="campo"
        />
        <span className="mt-1 block text-xs text-stone-500">JPG, PNG, WEBP ou GIF · até 1,5 MB por foto.</span>
      </label>

      <label className="flex items-start gap-2 text-sm">
        <input type="checkbox" name="aceite" value="1" required className="mt-0.5 h-4 w-4" />
        <span>Confiro as quantidades e as condições aparentes dos equipamentos recebidos.</span>
      </label>

      <SubmitButton className="w-full">Confirmar recebimento</SubmitButton>
      <p className="text-center text-xs text-stone-500">
        A confirmação é registrada uma única vez, com data, horário e identificação.
      </p>
    </form>
  );
}
