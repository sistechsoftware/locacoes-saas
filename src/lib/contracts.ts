import "server-only";
import { batch, insert, nextNumber, one, run } from "./db";
import { getSettings, renderTemplate, renderTemplateHtml, settingsDaEmpresa, type Settings } from "./settings";
import { getCompanySignature } from "./assinatura-empresa";
import { contractUsesHtml, itensParaHtml, marcaConfiavel } from "./contract-html";
import {
  clausulasAplicaveis,
  clausulasHtml,
  clausulasTexto,
  inserirAntesDoFecho,
  snapshotClausulas,
  snapshotReposicoes,
  valoresReposicaoHtml,
  valoresReposicaoTexto,
} from "./contract-clauses";
import { componentesDosItens, getReservation, reservationItems, reservationMoney } from "./reservations";
import {
  adiantamentoPrevisto,
  adiantamentosRecebidos,
  percentualAdiantamento,
  percentuaisContrato,
  saldoContratualPrevisto,
} from "./receber";
import { exprDePct } from "./desconto";
import { dateBR, dataPorExtensoBR, docBR, money, nowLocal, percentualBR, phoneBR, today } from "./format";

/* ------------------------------------------------------------------ */
/* Itens com frete ({{itens_com_frete}})                               */
/* ------------------------------------------------------------------ */

/** Item da reserva no minimo que o contrato usa para listar. */
export type ItemContrato = {
  qty: number;
  product_name: string;
  subtotal_cents: number;
  /**
   * Composicao CONTRATADA do kit (vazia em produto simples): quantas pecas de
   * cada componente a reserva leva. Vem do retrato gravado na reserva, nunca do
   * cadastro atual do kit — mudar a receita de um kit nao altera contratos
   * antigos.
   */
  componentes?: { name: string; qty: number }[];
};

/**
 * Descricao do item no contrato, com a composicao do kit entre parenteses na
 * MESMA linha: "10x Kit Mesa + Cadeiras (10 Mesa e 40 Cadeira)".
 *
 * Produto comum sai exatamente como sempre saiu (sem parenteses). Os nomes dos
 * componentes sao os do cadastro do produto, preservados como estao — o
 * contrato nao inventa plural nem singular.
 */
export function nomeItemContrato(nome: string, componentes?: { name: string; qty: number }[] | null): string {
  const partes = (componentes ?? [])
    .filter((c) => c && Number(c.qty) > 0 && String(c.name ?? "").trim() !== "")
    .map((c) => `${Number(c.qty)} ${String(c.name).trim()}`);
  return partes.length ? `${nome} (${partes.join(" e ")})` : nome;
}

/**
 * Itens da reserva ja com a composicao contratada de cada kit, prontos para as
 * duas variaveis de itens.
 *
 * Uma unica leitura da composicao atende {{itens}} e {{itens_com_frete}}, no
 * modelo de impressao e no digital.
 */
async function itensDoContrato(reservationId: number, companyId?: number): Promise<ItemContrato[]> {
  const [itens, composicoes] = await Promise.all([
    reservationItems(reservationId, companyId),
    componentesDosItens(reservationId, companyId),
  ]);
  return itens.map((i) => ({
    ...i,
    // quantidade total de cada componente = receita historica x quantidade contratada
    componentes: (composicoes.get(i.id) ?? []).map((c) => ({ name: c.name, qty: c.qty_per_unit * (Number(i.qty) || 0) })),
  }));
}

/** Linha de {{itens}} (formato antigo, com os pontos) de um item. */
function linhaItemSimples(i: ItemContrato): string {
  return `${i.qty} x ${nomeItemContrato(i.product_name, i.componentes)} .......... ${money(i.subtotal_cents)}`;
}

/**
 * Linhas de {{itens_com_frete}}: cada item locado com quantidade e subtotal e,
 * quando a reserva tem frete contratado, o servico de frete como ultima linha.
 *
 * A variavel {{itens}} continua sendo montada exatamente como sempre foi (veja
 * buildContractBody/buildContractBodyDigital); esta funcao e o UNICO lugar que
 * monta a lista nova, para o modelo de impressao e o digital nao divergirem.
 */
export function linhasItensComFrete(items: ItemContrato[], freightCents: number): string[] {
  const linhas = (items ?? [])
    .filter((i) => String(i?.product_name ?? "").trim() !== "")
    .map((i) => `${i.qty} x ${nomeItemContrato(i.product_name, i.componentes)} — ${money(i.subtotal_cents)}`);
  if (Number(freightCents) > 0) linhas.push(`Serviço de frete — ${money(freightCents)}`);
  return linhas;
}

/**
 * {{itens_com_frete}} em TEXTO PURO: titulo, linhas e total.
 *
 * O total e o total da reserva — o MESMO de {{valor_total}}, que ja inclui
 * frete, montagem, desmontagem, outros servicos, hora extra e desconto (veja
 * recalcReservation em ./reservations).
 */
export function itensComFreteTexto(items: ItemContrato[], freightCents: number, totalCents: number): string {
  const linhas = linhasItensComFrete(items, freightCents);
  if (!linhas.length) return "";
  return ["ITENS DA RESERVA", "", ...linhas.map((l) => `- ${l}`), "", `Total: ${money(totalCents)}`].join("\n");
}

/** {{itens_com_frete}} no modelo formatado (HTML): lista + total em negrito. */
export function itensComFreteHtml(items: ItemContrato[], freightCents: number, totalCents: number): string {
  const linhas = linhasItensComFrete(items, freightCents);
  if (!linhas.length) return "";
  return `<p><b>ITENS DA RESERVA</b></p>${itensParaHtml(linhas)}<p><b>Total: ${money(totalCents)}</b></p>`;
}

/**
 * Acrescenta os blocos GERADOS pelo sistema quando o modelo nao tem os
 * marcadores.
 *
 * Modelo antigo/personalizado continua valido: quem ja usa {{clausulas}} e
 * {{valores_reposicao}} decide onde eles aparecem; quem nao usa recebe os dois
 * blocos antes do fecho (assinatura/data), sem precisar reconstruir o modelo.
 */
function completarComBlocosGerados(
  documento: string,
  modelo: string,
  html: boolean,
  blocos: { reposicoes: string; clausulas: string },
): string {
  const temMarcador = (nome: string) => new RegExp(`\\{\\{\\s*${nome}\\s*\\}\\}`).test(modelo);
  let saida = documento;
  if (!temMarcador("valores_reposicao")) saida = inserirAntesDoFecho(saida, blocos.reposicoes, html);
  if (!temMarcador("clausulas")) saida = inserirAntesDoFecho(saida, blocos.clausulas, html);
  return saida;
}

/** Monta o texto do contrato a partir do modelo configurado e dos dados da reserva. */
export async function buildContractBody(reservationId: number, contractNumber: string): Promise<string> {
  const s = await getSettings();
  const r = await getReservation(reservationId);
  if (!r) throw new Error("Reserva não encontrada");
  const items = await itensDoContrato(reservationId);
  const m = await reservationMoney(reservationId);
  const selecao = await clausulasAplicaveis(reservationId);
  const blocosTexto = {
    reposicoes: valoresReposicaoTexto(selecao.equipamentos),
    clausulas: clausulasTexto(selecao.clausulas),
  };

  /**
   * Modelo antigo em texto puro segue o caminho de sempre, byte a byte. Modelo
   * formatado (HTML) recebe as mesmas variaveis, mas com {{itens}} em lista
   * HTML e as demais variaveis escapadas (veja renderTemplateHtml).
   */
  if (!contractUsesHtml(s.contract_template)) {
    const itensTexto = items.map((i) => `- ${linhaItemSimples(i)}`).join("\n");

    const texto = renderTemplate(
      s.contract_template,
      {
        ...(await variaveisComuns(s, r, m, contractNumber)),
        itens: itensTexto,
        itens_com_frete: itensComFreteTexto(items, r.freight_cents, r.total_cents),
        valores_reposicao: blocosTexto.reposicoes,
        clausulas: blocosTexto.clausulas,
      },
      // campo sem cadastro vira linha para preencher a mao no documento impresso
      { vazio: "linha" },
    );
    return completarComBlocosGerados(texto, s.contract_template, false, blocosTexto);
  }

  const vars = {
    ...(await variaveisComuns(s, r, m, contractNumber)),
    itens: marcaConfiavel(itensParaHtml(items.map((i) => linhaItemSimples(i)))),
    itens_com_frete: marcaConfiavel(itensComFreteHtml(items, r.freight_cents, r.total_cents)),
    valores_reposicao: marcaConfiavel(valoresReposicaoHtml(selecao.equipamentos)),
    clausulas: marcaConfiavel(clausulasHtml(selecao.clausulas)),
  };

  const html = renderTemplateHtml(s.contract_template, vars, { vazio: "linha" });
  return completarComBlocosGerados(html, s.contract_template, true, {
    reposicoes: valoresReposicaoHtml(selecao.equipamentos),
    clausulas: clausulasHtml(selecao.clausulas),
  });
}

/**
 * Monta o corpo do contrato DIGITAL, a partir do modelo digital.
 *
 * E este corpo que o cliente le e assina no link publico: o mesmo texto que
 * sai daqui e congelado em body_snapshot no momento da assinatura. O modelo de
 * impressao nao participa deste caminho — e essa separacao que garante que
 * editar um modelo nao mexe no outro.
 */
export async function buildContractBodyDigital(
  reservationId: number,
  contractNumber: string,
  /**
   * Empresa dona do contrato, quando o chamador ja a conhece.
   *
   * O caminho PUBLICO (/assinar/[token]) abre sem sessao, entao o fallback de
   * tenant resolvia a empresa PADRAO do banco e a leitura da reserva valhava
   * para a empresa errada — "Reserva não encontrada" e o link do cliente
   * quebrando na primeira abertura. A pagina publica le o company_id do
   * registro pelo token e passa ele aqui; os fluxos autenticados continuam sem
   * argumento e usam a sessao, exatamente como antes.
   */
  companyId?: number,
): Promise<string> {
  const s = companyId !== undefined ? await settingsDaEmpresa(companyId) : await getSettings();
  const r = await getReservation(reservationId, companyId);
  if (!r) throw new Error("Reserva não encontrada");
  const items = await itensDoContrato(reservationId, companyId);
  const m = await reservationMoney(reservationId, companyId);
  const selecao = await clausulasAplicaveis(reservationId, companyId);
  const blocosTexto = {
    reposicoes: valoresReposicaoTexto(selecao.equipamentos),
    clausulas: clausulasTexto(selecao.clausulas),
  };

  if (!contractUsesHtml(s.contract_template_digital)) {
    const itensTexto = items.map((i) => `- ${linhaItemSimples(i)}`).join("\n");

    const texto = renderTemplate(
      s.contract_template_digital,
      {
        ...(await variaveisComuns(s, r, m, contractNumber, companyId)),
        // disponivel so no modelo digital: cidade + data de abertura por extenso
        data_assinatura_digital: variavelDataAssinaturaDigital(),
        itens: itensTexto,
        itens_com_frete: itensComFreteTexto(items, r.freight_cents, r.total_cents),
        valores_reposicao: blocosTexto.reposicoes,
        clausulas: blocosTexto.clausulas,
      },
      { vazio: "linha" },
    );
    return completarComBlocosGerados(texto, s.contract_template_digital, false, blocosTexto);
  }

  const vars = {
    ...(await variaveisComuns(s, r, m, contractNumber, companyId)),
    // disponivel so no modelo digital: cidade + data de abertura por extenso
    data_assinatura_digital: variavelDataAssinaturaDigital(),
    itens: marcaConfiavel(itensParaHtml(items.map((i) => linhaItemSimples(i)))),
    itens_com_frete: marcaConfiavel(itensComFreteHtml(items, r.freight_cents, r.total_cents)),
    valores_reposicao: marcaConfiavel(valoresReposicaoHtml(selecao.equipamentos)),
    clausulas: marcaConfiavel(clausulasHtml(selecao.clausulas)),
  };

  const html = renderTemplateHtml(s.contract_template_digital, vars, { vazio: "linha" });
  return completarComBlocosGerados(html, s.contract_template_digital, true, {
    reposicoes: valoresReposicaoHtml(selecao.equipamentos),
    clausulas: clausulasHtml(selecao.clausulas),
  });
}

/**
 * Variaveis do contrato que nao dependem do formato do modelo.
 *
 * E o UNICO ponto em que os dois formatos (impressao e digital) montam suas
 * variaveis: qualquer valor novo entra aqui para valer nos dois, sem lógica
 * duplicada. `companyId` acompanha o da propria reserva (a pagina publica de
 * assinatura passa o do token) para a leitura financeira ficar no mesmo escopo
 * de tenant da reserva; sem ele vale a sessao, como em getReservation.
 */
async function variaveisComuns(
  s: Settings,
  r: any,
  m: { deposit: number },
  contractNumber: string,
  companyId?: number,
): Promise<Record<string, string | number | null | undefined>> {
  /* Condicoes comerciais da contratacao, nunca o caixa: o adiantamento previsto
   * nao muda porque o cliente pagou (ou nao) — e dele que sai o saldo
   * contratual previsto. O total contratado e o proprio total da reserva. */
  const adiantamento = await adiantamentoPrevisto(r.id, companyId);
  const saldoContratual = saldoContratualPrevisto(r.total_cents, adiantamento);
  const pctAdiantamento = await percentualAdiantamento(companyId);
  /* Percentuais das novas variaveis: o adiantamento EFETIVAMENTE RECEBIDO
   * prevalece sobre o padrao da empresa; sem recebimento, vale o padrao. O
   * total e o MESMO de {{valor_total}} (reservations.total_cents, com frete,
   * servicos, hora extra e desconto ja na composicao) — nenhuma leitura nova
   * de dinheiro, so o retrato do momento. */
  const percentuais = percentuaisContrato(
    r.total_cents,
    await adiantamentosRecebidos(r.id, companyId),
    pctAdiantamento,
  );

  return {
      empresa: s.company_name,
      cnpj: docBR(s.company_doc),
      endereco_empresa: s.company_address,
      telefone_empresa: phoneBR(s.company_phone),
      cidade_empresa: s.company_city,
      cliente: r.customer_name,
      cliente_doc: docBR(r.customer_doc),
      cliente_telefone: phoneBR(r.customer_phone),
      cliente_email: r.customer_email,
      cliente_bairro: r.customer_district,
      cliente_cidade: r.customer_city,
      cliente_endereco: [r.address, r.district, r.city].filter(Boolean).join(", "),
      contrato: contractNumber,
      reserva: r.number,
      data_evento: dateBR(r.event_date),
      endereco_evento: [r.address, r.district, r.city].filter(Boolean).join(", "),
      data_entrega: r.delivery_at ? `${dateBR(r.delivery_at)} ${r.delivery_at.slice(11, 16)}` : "",
      data_retirada: r.pickup_at ? `${dateBR(r.pickup_at)} ${r.pickup_at.slice(11, 16)}` : "",
      valor_itens: money(r.items_cents),
      valor_frete: money(r.freight_cents),
      valor_montagem: money(r.assembly_cents),
      valor_desmontagem: money(r.disassembly_cents),
      valor_outros: money(r.other_cents),
      valor_desconto: money(r.discount_cents),
      valor_total: money(r.total_cents),
      valor_caucao: money(m.deposit),
      // adiantamento previsto pelas condicoes da reserva (ou pelo percentual
      // padrao da empresa) e saldo contratual previsto (total - adiantamento),
      // independentes dos pagamentos feitos
      adiantamento_valor: money(adiantamento),
      // percentual contratual da empresa ("30%"), para a clausula do contrato
      // nao precisar fixar o numero no texto; sem percentual configurado sai
      // vazio — e a estrategia "linha" nao desenha sublinhado em variavel
      // calculada (fora do LARGURA_LINHA), entao ela nao aparece
      adiantamento_percentual: pctAdiantamento > 0 ? (exprDePct(pctAdiantamento) ?? "") : "",
      // percentual REAL do adiantamento recebido (ou o padrao da empresa, sem
      // recebimento) e o saldo restante correspondente, sempre somando 100%
      percentual_adiantamento: percentualBR(percentuais.adiantamento),
      percentual_saldo: percentualBR(percentuais.saldo),
      valor_saldo: money(saldoContratual),
      data_hoje: dateBR(today()),
  };
}

/**
 * Data de abertura do contrato digital, no formato de cidade e data por
 * extenso: "Uberlândia, 12 de setembro de 2026".
 *
 * Cidade fixa (Uberlândia), data do dia em que o cliente abriu o link para
 * assinar — calculada no fuso do negocio (America/Sao_Paulo, mesma estrategia
 * de today()). Nao e a data da reserva nem a data da assinatura.
 */
function variavelDataAssinaturaDigital(): string {
  return `Uberlândia, ${dataPorExtensoBR(today())}`;
}

/**
 * Cria o contrato da reserva (ou devolve o existente).
 *
 * company_signature_included registra se a assinatura da empresa ja estava
 * cadastrada no momento da geracao: so contratos criados a partir de agora
 * recebem o bloco dela na impressao. Contratos anteriores ficam com NULL e
 * continuam saindo exatamente como sempre sairam.
 */
export async function ensureContract(reservationId: number, userId?: number): Promise<number> {
  const existing = await one<any>(
    `SELECT id FROM contracts WHERE reservation_id = ? AND status <> 'cancelado' ORDER BY id DESC LIMIT 1`,
    [reservationId],
  );
  if (existing) return existing.id;
  return await criarContrato(reservationId, userId);
}

/**
 * Cria SEMPRE um contrato novo da reserva, com numeracao nova e corpo montado
 * a partir dos dados ATUAIS (empresa em company_settings, itens e valores da
 * reserva).
 *
 * E o caminho da substituicao: `ensureContract` reaproveita o contrato vigente
 * (que e justamente o que se quer aposentar), entao a substituicao precisa de
 * uma criacao que nunca devolva um contrato existente.
 *
 * Empresa do contrato = empresa da reserva (a action ja validou a posse).
 */
async function criarContrato(reservationId: number, userId?: number): Promise<number> {
  const dono = await one<{ company_id: number }>(`SELECT company_id FROM reservations WHERE id = ?`, [reservationId]);
  const number = await nextNumber("contracts", "CTR");
  const body = await buildContractBody(reservationId, number);
  const temAssinaturaEmpresa = (await getCompanySignature()) !== null;
  /*
   * Snapshot do que foi aplicado AGORA: clausulas e valores de reposicao usados
   * na geracao ficam gravados junto do contrato. O body ja e congelado, e
   * editar categoria, clausula ou valor de reposicao depois nao alcanca este
   * registro — ele e a prova estruturada do momento da contratacao.
   */
  const selecao = await clausulasAplicaveis(reservationId, dono?.company_id);
  // body_generated guarda o texto do MODELO neste momento: e a referencia para
  // saber, depois, se body ainda e o texto gerado ou ja foi personalizado.
  return await insert(
    `INSERT INTO contracts (number, reservation_id, status, body, body_generated, created_by, company_signature_included, company_id, clauses_snapshot, replacements_snapshot) VALUES (?,?,'pendente',?,?,?,?,?,?,?)`,
    [
      number,
      reservationId,
      body,
      body,
      userId ?? null,
      temAssinaturaEmpresa ? 1 : 0,
      dono?.company_id ?? 1,
      snapshotClausulas(selecao.clausulas),
      snapshotReposicoes(selecao.equipamentos),
    ],
  );
}

/* ------------------------------------------------------------------ */
/* Texto do contrato: gerado pelo modelo x personalizado pelo usuario  */
/* ------------------------------------------------------------------ */

export type ContratoTexto = {
  id: number;
  number: string;
  reservation_id: number;
  body: string | null;
  body_generated?: string | null;
  body_manual_at?: string | null;
};

/**
 * O texto do contrato foi personalizado pelo operador?
 *
 * Duas evidencias, na ordem em que a informacao e segura:
 *   1. body_manual_at preenchido: houve edicao manual (marcacao explicita);
 *   2. body diferente do ultimo texto do modelo (body_generated).
 *
 * Contrato antigo, com os dois campos NULL, devolve false: e tratado como
 * texto do modelo, exatamente o comportamento que ja existia.
 */
export function contratoTemEdicaoManual(c: {
  body?: string | null;
  body_generated?: string | null;
  body_manual_at?: string | null;
}): boolean {
  if (c.body_manual_at) return true;
  if (c.body_generated === null || c.body_generated === undefined) return false;
  return c.body !== c.body_generated;
}

/**
 * Salva o texto editado a mao.
 *
 * Grava body (a versao vigente, a que a tela, a impressao e o link publico
 * usam) e marca body_manual_at. body_generated NAO e tocado: ele continua
 * guardando o texto do modelo, que e o que permite regerar outros contratos
 * sem perder este.
 */
export async function salvarCorpoManual(contractId: number, companyId: number, body: string): Promise<void> {
  await run(`UPDATE contracts SET body = ?, body_manual_at = ? WHERE id = ? AND company_id = ?`, [
    body,
    nowLocal(),
    contractId,
    companyId,
  ]);
}

export type ResultadoRegeneracao = {
  /** O texto vigente foi substituido pelo texto novo do modelo. */
  atualizado: boolean;
  /** O contrato tinha edicao manual e o texto personalizado foi preservado. */
  manual: boolean;
};

/**
 * Regera o texto a partir do modelo e dos dados atuais da reserva SEM apagar a
 * edicao manual.
 *
 *   * contrato ainda no texto do modelo: body passa a ser o texto novo (e
 *     body_generated tambem) — comportamento de sempre;
 *   * contrato personalizado: body fica intacto e so body_generated e
 *     atualizado. O operador e avisado (a action devolve a mensagem).
 *
 * A decisao fica aqui, e nao na action, para a mesma regra valer em qualquer
 * caminho que venha a regerar um contrato.
 */
export async function regenerarCorpoContrato(
  c: ContratoTexto,
  usarModeloDigital: boolean,
  companyId?: number,
): Promise<ResultadoRegeneracao> {
  const gerado = usarModeloDigital
    ? await buildContractBodyDigital(c.reservation_id, c.number, companyId)
    : await buildContractBody(c.reservation_id, c.number);

  if (contratoTemEdicaoManual(c)) {
    await run(`UPDATE contracts SET body_generated = ? WHERE id = ?`, [gerado, c.id]);
    return { atualizado: false, manual: true };
  }

  await run(`UPDATE contracts SET body = ?, body_generated = ? WHERE id = ?`, [gerado, gerado, c.id]);
  return { atualizado: true, manual: false };
}

export type ResultadoSubstituicao =
  | { ok: true; novoId: number; numero: string; anterior: string }
  | { ok: false; erro: string };

/**
 * Revoga o contrato atual e emite um novo com os dados cadastrais de agora.
 *
 * NADA e apagado. O contrato anterior recebe status 'cancelado' + revoked_at,
 * revoked_reason e revoked_by, tem os links de assinatura pendentes revogados
 * e aponta para o substituto em superseded_by_id; o novo guarda replaces_id.
 * O snapshot assinado (body_snapshot, document_hash, IP, PNG) fica intacto, e
 * a reserva, itens, valores, pagamentos, adiantamentos e caucao nao sao
 * tocados: a unica escrita acontece em contracts e contract_signatures.
 *
 * O lote final e atomico. Se ele falhar, o contrato recem-criado (ainda sem
 * link e sem assinatura) e descartado para nao existirem dois vigentes.
 */
export async function substituirContrato(
  contractId: number,
  companyId: number,
  usuario: { id: number },
  motivo: string,
): Promise<ResultadoSubstituicao> {
  const atual = await one<any>(
    `SELECT id, number, reservation_id, status, superseded_by_id FROM contracts WHERE id = ? AND company_id = ?`,
    [contractId, companyId],
  );
  if (!atual) return { ok: false, erro: "Contrato não encontrado." };
  if (atual.superseded_by_id) return { ok: false, erro: `O contrato ${atual.number} já foi substituído.` };
  if (atual.status === "cancelado") return { ok: false, erro: `O contrato ${atual.number} está cancelado.` };

  const razao = String(motivo ?? "").trim().slice(0, 300);
  if (razao.length < 3) return { ok: false, erro: "Informe o motivo da substituição." };

  // Primeiro o novo documento, com os dados atuais. Se falhar aqui, nada muda.
  const novoId = await criarContrato(atual.reservation_id, usuario.id);
  const novo = await one<{ number: string }>(`SELECT number FROM contracts WHERE id = ?`, [novoId]);
  if (!novo) return { ok: false, erro: "Não foi possível gerar o novo contrato." };

  const agora = nowLocal();
  try {
    await batch([
      {
        // nenhum link antigo pode continuar valido depois da substituicao
        sql: `UPDATE contract_signatures SET status='revogado', revoked_at=? WHERE contract_id=? AND status='pendente'`,
        params: [agora, contractId],
      },
      {
        sql: `UPDATE contracts
                 SET status='cancelado', revoked_at=?, revoked_reason=?, revoked_by=?, superseded_by_id=?
               WHERE id=? AND company_id=? AND status <> 'cancelado'`,
        params: [agora, razao, usuario.id, novoId, contractId, companyId],
      },
      {
        sql: `UPDATE contracts SET replaces_id=? WHERE id=? AND company_id=?`,
        params: [contractId, novoId, companyId],
      },
    ]);
  } catch {
    await run(`DELETE FROM contracts WHERE id = ? AND company_id = ?`, [novoId, companyId]);
    return { ok: false, erro: "Não foi possível concluir a substituição. Tente novamente." };
  }

  return { ok: true, novoId, numero: novo.number, anterior: atual.number };
}
