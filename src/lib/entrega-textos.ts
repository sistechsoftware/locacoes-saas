/**
 * Textos e estados do Comprovante Digital de Entrega.
 *
 * Modulo SEM `server-only` e sem acesso a banco: e importado tambem pelo
 * componente de cliente da pagina publica (radio de opcoes e declaracao).
 */

export type OpcaoEntrega = "sem_divergencia" | "divergencia_quantidade" | "avaria";

export const OPCOES_ENTREGA: { value: OpcaoEntrega; label: string }[] = [
  {
    value: "sem_divergencia",
    label: "Recebi e conferi os equipamentos sem identificar divergências.",
  },
  {
    value: "divergencia_quantidade",
    label: "Recebi os equipamentos, mas identifiquei divergências nas quantidades.",
  },
  {
    value: "avaria",
    label: "Recebi os equipamentos, mas identifiquei avarias ou problemas nas condições aparentes.",
  },
];

export const DECLARACAO_ENTREGA =
  "Declaro que recebi os equipamentos relacionados neste documento e tive a oportunidade de conferir suas quantidades e condições aparentes no momento da entrega.";

export type EstadoEntrega =
  | "nao_iniciado"
  | "link_gerado"
  | "aguardando_confirmacao"
  | "confirmado"
  | "divergencia"
  | "avaria";

export const ESTADO_ENTREGA: Record<EstadoEntrega, string> = {
  nao_iniciado: "Não iniciado",
  link_gerado: "Link gerado",
  aguardando_confirmacao: "Aguardando confirmação",
  confirmado: "Entrega confirmada",
  divergencia: "Entrega confirmada com divergência",
  avaria: "Entrega confirmada com avaria",
};

/** Traduz o registro para o estado mostrado no painel da reserva. */
export function estadoDoComprovante(c: any | null | undefined): EstadoEntrega {
  if (!c) return "nao_iniciado";
  if (c.status === "confirmado") {
    if (c.outcome === "avaria") return "avaria";
    if (c.outcome === "divergencia_quantidade") return "divergencia";
    return "confirmado";
  }
  if (c.status === "cancelado") return "link_gerado";
  return c.viewed_at ? "aguardando_confirmacao" : "link_gerado";
}
