import "server-only";
import { certificadoAtivo, type CertificadoPublico } from "@/lib/fiscal/certificado";

/** Só metadados públicos do certificado chegam à tela. */
export const CERTIFICADO_PUBLICO_VAZIO: CertificadoPublico = {
  id: 0,
  label: "",
  kind: "A1",
  subjectCn: "",
  issuerCn: "",
  serialNumber: "",
  fingerprintSha256: "",
  validFrom: "",
  validUntil: "",
  active: false,
  lastValidatedAt: null,
  situacao: "ausente",
};

export async function obterCertificadoParaTela(companyId: number): Promise<CertificadoPublico> {
  return (await certificadoAtivo(companyId)) ?? CERTIFICADO_PUBLICO_VAZIO;
}

/** Token de idempotência gerado no servidor por renderização do formulário. */
export function novoTokEmissao(companyId: number): string {
  const rand = crypto.getRandomValues(new Uint8Array(12));
  const hex = Array.from(rand)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `FS-${companyId}-${Date.now().toString(36)}-${hex}`;
}
