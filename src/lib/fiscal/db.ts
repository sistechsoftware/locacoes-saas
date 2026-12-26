import "server-only";
import { all, batch, getDb, insert, one, run } from "../db";
import {
  validarDadosFiscaisEmpresa,
  validarServicoFiscal,
  validarTomador,
  type DadosFiscaisEmpresa,
  type DadosServicoFiscal,
  type DadosTomador,
} from "./types";
import { montarPrefillReserva, type PrefillReserva } from "./reserva";

/**
 * Persistência do módulo fiscal. TODA leitura e escrita recebe companyId
 * explícito do contexto autenticado (nunca do formulário) e o filtra na query.
 */

/* ------------------------------ configuração ------------------------------ */

export async function obterConfigFiscal(companyId: number): Promise<any | null> {
  return (await one<any>(`SELECT * FROM fiscal_company_settings WHERE company_id = ?`, [companyId])) ?? null;
}

export async function salvarConfigFiscal(
  companyId: number,
  dados: DadosFiscaisEmpresa,
): Promise<{ ok: true; config: any } | { ok: false; erro: string }> {
  const v = validarDadosFiscaisEmpresa(dados);
  if (!v.ok) return { ok: false, erro: v.erro };
  const d = v.valor;
  await run(
    `INSERT INTO fiscal_company_settings
       (company_id, legal_name, trade_name, cnpj, municipal_registration,
        address_street, address_number, address_complement, address_district, address_city,
        address_state, address_zip, municipality_ibge, tax_regime, tax_framework,
        environment, dps_series, emission_enabled)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(company_id) DO UPDATE SET
       legal_name = excluded.legal_name, trade_name = excluded.trade_name,
       cnpj = excluded.cnpj, municipal_registration = excluded.municipal_registration,
       address_street = excluded.address_street, address_number = excluded.address_number,
       address_complement = excluded.address_complement, address_district = excluded.address_district,
       address_city = excluded.address_city, address_state = excluded.address_state,
       address_zip = excluded.address_zip, municipality_ibge = excluded.municipality_ibge,
       tax_regime = excluded.tax_regime, tax_framework = excluded.tax_framework,
       environment = excluded.environment, dps_series = excluded.dps_series,
       emission_enabled = excluded.emission_enabled,
       updated_at = datetime('now','localtime')`,
    [
      companyId,
      d.legalName,
      d.tradeName,
      d.cnpj,
      d.municipalRegistration,
      d.addressStreet,
      d.addressNumber,
      d.addressComplement,
      d.addressDistrict,
      d.addressCity,
      d.addressState,
      d.addressZip,
      d.municipalityIbge,
      d.taxRegime,
      d.taxFramework,
      d.environment,
      d.dpsSeries,
      d.emissionEnabled ? 1 : 0,
    ],
  );
  return { ok: true, config: await obterConfigFiscal(companyId) };
}

/** Reserva o próximo número de DPS da empresa de forma atômica (UPDATE condicional). */
export async function alocarNumeroDps(companyId: number): Promise<number> {
  for (let tentativa = 0; tentativa < 8; tentativa++) {
    const row = await one<{ next_dps_number: number }>(
      `SELECT next_dps_number FROM fiscal_company_settings WHERE company_id = ?`,
      [companyId],
    );
    if (!row) throw new Error("Configuração fiscal da empresa não cadastrada.");
    const numero = Number(row.next_dps_number);
    const res = await run(
      `UPDATE fiscal_company_settings SET next_dps_number = next_dps_number + 1, updated_at = datetime('now','localtime')
        WHERE company_id = ? AND next_dps_number = ?`,
      [companyId, numero],
    );
    if (Number((res as any)?.meta?.changes ?? 0) === 1) return numero;
  }
  throw new Error("Não foi possível reservar o número da DPS. Tente novamente.");
}

/* ------------------------------ serviços ------------------------------ */

export async function listarServicosFiscais(companyId: number, incluirInativos = false): Promise<any[]> {
  return await all<any>(
    `SELECT * FROM fiscal_service_configs WHERE company_id = ? ${incluirInativos ? "" : "AND active = 1"} ORDER BY active DESC, name COLLATE NOCASE`,
    [companyId],
  );
}

export async function obterServicoFiscal(companyId: number, id: number): Promise<any | null> {
  return (await one<any>(`SELECT * FROM fiscal_service_configs WHERE id = ? AND company_id = ?`, [id, companyId])) ?? null;
}

export async function salvarServicoFiscal(
  companyId: number,
  id: number | null,
  dados: DadosServicoFiscal,
): Promise<{ ok: true; id: number } | { ok: false; erro: string }> {
  const v = validarServicoFiscal(dados);
  if (!v.ok) return { ok: false, erro: v.erro };
  const d = v.valor;
  if (id) {
    const atual = await obterServicoFiscal(companyId, id);
    if (!atual) return { ok: false, erro: "Serviço fiscal não encontrado." };
    await run(
      `UPDATE fiscal_service_configs SET name=?, service_code=?, description=?, municipal_tax_code=?,
              iss_rate=?, incidence_municipality_ibge=?, withholding_indicator=?, nbs_code=?,
              issqn_taxation=?, ibscbs_cst=?, ibscbs_c_class_trib=?, ibscbs_c_ind_op=?,
              ibscbs_ncm=?, ibscbs_ncm_desc=?, ibscbs_ncm_qty=?,
              approx_tax_fed=?, approx_tax_est=?, approx_tax_mun=?,
              updated_at=datetime('now','localtime')
        WHERE id=? AND company_id=?`,
      [
        d.name, d.serviceCode, d.description, d.municipalTaxCode, d.issRate, d.incidenceMunicipalityIbge,
        d.withholdingIndicator, d.nbsCode, d.issqnTaxation, d.ibscbsCst, d.ibscbsCClassTrib, d.ibscbsCIndOp,
        d.ibscbsNcm, d.ibscbsNcmDesc, d.ibscbsNcmQty, d.approxTaxFed, d.approxTaxEst, d.approxTaxMun, id, companyId,
      ],
    );
    return { ok: true, id };
  }
  const novo = await insert(
    `INSERT INTO fiscal_service_configs
       (company_id, name, service_code, description, municipal_tax_code, iss_rate,
        incidence_municipality_ibge, withholding_indicator, nbs_code,
        issqn_taxation, ibscbs_cst, ibscbs_c_class_trib, ibscbs_c_ind_op,
        ibscbs_ncm, ibscbs_ncm_desc, ibscbs_ncm_qty,
        approx_tax_fed, approx_tax_est, approx_tax_mun)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [
      companyId, d.name, d.serviceCode, d.description, d.municipalTaxCode, d.issRate,
      d.incidenceMunicipalityIbge, d.withholdingIndicator, d.nbsCode,
      d.issqnTaxation, d.ibscbsCst, d.ibscbsCClassTrib, d.ibscbsCIndOp,
      d.ibscbsNcm, d.ibscbsNcmDesc, d.ibscbsNcmQty,
      d.approxTaxFed, d.approxTaxEst, d.approxTaxMun,
    ],
  );
  return { ok: true, id: novo };
}

export async function alternarServicoFiscal(companyId: number, id: number, ativo: boolean): Promise<boolean> {
  const atual = await obterServicoFiscal(companyId, id);
  if (!atual) return false;
  await run(
    `UPDATE fiscal_service_configs SET active = ?, updated_at = datetime('now','localtime') WHERE id = ? AND company_id = ?`,
    [ativo ? 1 : 0, id, companyId],
  );
  return true;
}

/* ------------------------------ tomadores ------------------------------ */

export async function listarTomadoresFiscais(companyId: number, limite = 200): Promise<any[]> {
  return await all<any>(
    `SELECT * FROM fiscal_takers WHERE company_id = ? ORDER BY name COLLATE NOCASE LIMIT ?`,
    [companyId, limite],
  );
}

export async function obterTomadorFiscal(companyId: number, id: number): Promise<any | null> {
  return (await one<any>(`SELECT * FROM fiscal_takers WHERE id = ? AND company_id = ?`, [id, companyId])) ?? null;
}

export async function salvarTomadorFiscal(
  companyId: number,
  dados: DadosTomador,
): Promise<{ ok: true; tomador: any } | { ok: false; erro: string }> {
  const v = validarTomador(dados);
  if (!v.ok) return { ok: false, erro: v.erro };
  const d = v.valor;
  const existente = await one<any>(
    `SELECT id FROM fiscal_takers WHERE company_id = ? AND doc_type = ? AND doc = ?`,
    [companyId, d.docType, d.doc],
  );
  if (existente) {
    await run(
      `UPDATE fiscal_takers SET name=?, email=?, phone=?, address_street=?, address_number=?,
              address_complement=?, address_district=?, address_city=?, address_state=?, address_zip=?,
              municipality_ibge=?, updated_at=datetime('now','localtime')
        WHERE id=? AND company_id=?`,
      [d.name, d.email, d.phone, d.addressStreet, d.addressNumber, d.addressComplement, d.addressDistrict, d.addressCity, d.addressState, d.addressZip, d.municipalityIbge, existente.id, companyId],
    );
    return { ok: true, tomador: await obterTomadorFiscal(companyId, existente.id) };
  }
  const id = await insert(
    `INSERT INTO fiscal_takers
       (company_id, doc_type, doc, name, email, phone, address_street, address_number,
        address_complement, address_district, address_city, address_state, address_zip, municipality_ibge)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [companyId, d.docType, d.doc, d.name, d.email, d.phone, d.addressStreet, d.addressNumber, d.addressComplement, d.addressDistrict, d.addressCity, d.addressState, d.addressZip, d.municipalityIbge],
  );
  return { ok: true, tomador: await obterTomadorFiscal(companyId, id) };
}

/* ------------------------------ DPS / NFS-e ------------------------------ */

export async function listarDpsFiscais(companyId: number, limite = 100): Promise<any[]> {
  return await all<any>(
    `SELECT * FROM fiscal_dps WHERE company_id = ? ORDER BY id DESC LIMIT ?`,
    [companyId, limite],
  );
}

export async function obterDpsFiscal(companyId: number, id: number): Promise<any | null> {
  return (await one<any>(`SELECT * FROM fiscal_dps WHERE id = ? AND company_id = ?`, [id, companyId])) ?? null;
}

export async function listarNotasFiscais(companyId: number, limite = 100): Promise<any[]> {
  return await all<any>(
    `SELECT n.*, d.dps_id AS dps_identifier, d.environment, d.description, d.service_code, d.iss_rate,
            d.source_type, d.source_id, r.number AS reservation_number
       FROM fiscal_nfse n
       JOIN fiscal_dps d ON d.id = n.dps_id AND d.company_id = n.company_id
       LEFT JOIN reservations r
         ON r.company_id = n.company_id
        AND r.id = COALESCE(n.reservation_id, CASE WHEN d.source_type = 'reservation' THEN d.source_id END)
      WHERE n.company_id = ? ORDER BY n.id DESC LIMIT ?`,
    [companyId, limite],
  );
}

export async function obterNotaFiscal(companyId: number, id: number): Promise<any | null> {
  return (
    (await one<any>(
      `SELECT n.*, d.dps_id AS dps_identifier, d.environment, d.description, d.service_code, d.iss_rate, d.withholding
         FROM fiscal_nfse n JOIN fiscal_dps d ON d.id = n.dps_id AND d.company_id = n.company_id
        WHERE n.id = ? AND n.company_id = ?`,
      [id, companyId],
    )) ?? null
  );
}

/** Busca uma reserva da empresa para pré-preencher a emissão (nunca cruza tenant). */
export async function reservaParaEmissao(companyId: number, reservationId: number): Promise<any | null> {
  return (
    (await one<any>(
      `SELECT r.id, r.number, r.customer_id, r.status, r.event_date, r.delivery_at, r.pickup_at,
              r.address, r.district, r.city, r.needs_delivery, r.needs_pickup, r.needs_assembly, r.needs_disassembly,
              r.items_cents, r.freight_cents, r.assembly_cents, r.disassembly_cents, r.other_cents,
              r.extension_cents, r.discount_cents, r.total_cents,
              c.name AS customer_name, c.doc AS customer_doc, c.email AS customer_email,
              c.phone AS customer_phone, c.whatsapp AS customer_whatsapp,
              c.address AS customer_address, c.district AS customer_district,
              c.city AS customer_city, c.zip AS customer_zip
         FROM reservations r JOIN customers c ON c.id = r.customer_id AND c.company_id = r.company_id
        WHERE r.id = ? AND r.company_id = ?`,
      [reservationId, companyId],
    )) ?? null
  );
}

/** Itens da reserva para a descrição fiscal (quantidade, nome, valores). */
export async function itensDaReservaParaEmissao(companyId: number, reservationId: number): Promise<any[]> {
  return await all<any>(
    `SELECT i.qty, i.unit_price_cents, i.discount_cents, i.subtotal_cents, p.name AS product_name, p.kind AS product_kind
       FROM reservation_items i
       JOIN products p ON p.id = i.product_id AND p.company_id = i.company_id
      WHERE i.reservation_id = ? AND i.company_id = ?
      ORDER BY i.id`,
    [reservationId, companyId],
  );
}

/** Notas fiscais vinculadas a uma reserva (o vínculo direto ou via DPS de origem). */
export async function listarNotasDaReserva(companyId: number, reservationId: number): Promise<any[]> {
  return await all<any>(
    `SELECT DISTINCT n.*
       FROM fiscal_nfse n
       JOIN fiscal_dps d ON d.id = n.dps_id AND d.company_id = n.company_id
      WHERE n.company_id = ?
        AND (n.reservation_id = ? OR (d.source_type = 'reservation' AND d.source_id = ?))
      ORDER BY n.id DESC`,
    [companyId, reservationId, reservationId],
  );
}

/** DPS da reserva que ainda estão pendentes, rejeitadas ou com falha. */
export async function listarDpsDaReserva(companyId: number, reservationId: number): Promise<any[]> {
  return await all<any>(
    `SELECT d.id, d.series, d.number, d.status, d.amount_cents, d.error_message, d.created_at, d.dps_id
       FROM fiscal_dps d
      WHERE d.company_id = ? AND d.source_type = 'reservation' AND d.source_id = ?
        AND d.status IN ('rascunho','enviando','processando','rejeitada','falha')
      ORDER BY d.id DESC`,
    [companyId, reservationId],
  );
}

/** Busca reservas da empresa para o campo "Vincular a uma reserva" (número, cliente ou CPF/CNPJ). */
export async function buscarReservasParaVinculo(companyId: number, termo: string, limite = 12): Promise<any[]> {
  const t = String(termo ?? "").trim().slice(0, 120);
  if (t.length < 1) return [];
  const like = `%${t.toLowerCase()}%`;
  const digitos = t.replace(/\D/g, "");
  const digLike = digitos ? `%${digitos}%` : null;
  const lim = Math.max(1, Math.min(30, Number(limite) || 12));
  return await all<any>(
    `SELECT r.id, r.number, r.status, r.event_date, r.delivery_at, r.pickup_at, r.total_cents,
            c.name AS customer_name, c.doc AS customer_doc,
            (SELECT COUNT(*) FROM fiscal_nfse n WHERE n.company_id = r.company_id AND n.reservation_id = r.id) AS notas_count
       FROM reservations r
       JOIN customers c ON c.id = r.customer_id AND c.company_id = r.company_id
      WHERE r.company_id = ?
        AND (lower(r.number) LIKE ?
          OR lower(c.name) LIKE ?
          OR (? IS NOT NULL AND replace(replace(replace(replace(COALESCE(c.doc,''),'.',''),'-',''),'/',''),' ','') LIKE ?))
      ORDER BY r.event_date DESC, r.id DESC
      LIMIT ?`,
    [companyId, like, like, digLike, digLike, lim],
  );
}

/** Payload completo do pré-preenchimento da NFS-e a partir de uma reserva. */
export async function prefillReservaParaEmissao(companyId: number, reservationId: number): Promise<PrefillReserva | null> {
  const reserva = await reservaParaEmissao(companyId, reservationId);
  if (!reserva) return null;
  const [itens, config, notas, dps] = await Promise.all([
    itensDaReservaParaEmissao(companyId, reservationId),
    obterConfigFiscal(companyId),
    listarNotasDaReserva(companyId, reservationId),
    listarDpsDaReserva(companyId, reservationId),
  ]);
  return montarPrefillReserva({ reserva, itens, config, notas, dps });
}

export async function resumoFiscal(companyId: number): Promise<{
  totalNotas: number;
  autorizadas: number;
  canceladas: number;
  rejeitadas: number;
  pendentes: number;
  valorAutorizadoCents: number;
  valorMesCents: number;
}> {
  const row = await one<any>(
    `SELECT
       COALESCE(SUM(CASE WHEN n.status = 'autorizada' THEN 1 ELSE 0 END),0) AS autorizadas,
       COALESCE(SUM(CASE WHEN n.status = 'cancelada' THEN 1 ELSE 0 END),0) AS canceladas,
       COALESCE(SUM(CASE WHEN n.status = 'autorizada' THEN n.amount_cents ELSE 0 END),0) AS valor_autorizado,
       COALESCE(SUM(CASE WHEN n.status = 'autorizada' AND substr(n.issue_at,1,7) = substr(date('now','localtime'),1,7) THEN n.amount_cents ELSE 0 END),0) AS valor_mes
     FROM fiscal_nfse n WHERE n.company_id = ?`,
    [companyId],
  );
  const dps = await one<any>(
    `SELECT
       COALESCE(SUM(CASE WHEN status = 'rejeitada' THEN 1 ELSE 0 END),0) AS rejeitadas,
       COALESCE(SUM(CASE WHEN status IN ('rascunho','enviando','processando') THEN 1 ELSE 0 END),0) AS pendentes
     FROM fiscal_dps WHERE company_id = ?`,
    [companyId],
  );
  return {
    totalNotas: Number(row?.autorizadas ?? 0) + Number(row?.canceladas ?? 0),
    autorizadas: Number(row?.autorizadas ?? 0),
    canceladas: Number(row?.canceladas ?? 0),
    rejeitadas: Number(dps?.rejeitadas ?? 0),
    pendentes: Number(dps?.pendentes ?? 0),
    valorAutorizadoCents: Number(row?.valor_autorizado ?? 0),
    valorMesCents: Number(row?.valor_mes ?? 0),
  };
}

export async function registrarEvento(
  companyId: number,
  e: { dpsId?: number | null; nfseId?: number | null; type: string; protocol?: string | null; detail?: string | null },
): Promise<void> {
  await insert(
    `INSERT INTO fiscal_events (company_id, dps_id, nfse_id, type, protocol, detail) VALUES (?,?,?,?,?,?)`,
    [companyId, e.dpsId ?? null, e.nfseId ?? null, e.type, e.protocol ?? null, e.detail ? e.detail.slice(0, 2000) : null],
  );
}

export async function listarEventosFiscais(companyId: number, dpsId?: number, nfseId?: number): Promise<any[]> {
  if (dpsId) {
    return await all<any>(
      `SELECT * FROM fiscal_events WHERE company_id = ? AND dps_id = ? ORDER BY id DESC LIMIT 100`,
      [companyId, dpsId],
    );
  }
  if (nfseId) {
    return await all<any>(
      `SELECT * FROM fiscal_events WHERE company_id = ? AND nfse_id = ? ORDER BY id DESC LIMIT 100`,
      [companyId, nfseId],
    );
  }
  return await all<any>(`SELECT * FROM fiscal_events WHERE company_id = ? ORDER BY id DESC LIMIT 100`, [companyId]);
}

export async function registrarOperacaoFiscal(
  companyId: number,
  o: { userId?: number | null; operation: string; entity: string; entityId?: number | null; status?: string; detail?: string },
): Promise<void> {
  await insert(
    `INSERT INTO fiscal_operation_logs (company_id, user_id, operation, entity, entity_id, status, detail) VALUES (?,?,?,?,?,?,?)`,
    [companyId, o.userId ?? null, o.operation, o.entity, o.entityId ?? null, o.status ?? "ok", o.detail ? o.detail.slice(0, 1000) : null],
  );
}

export async function listarOperacoesFiscais(companyId: number, limite = 100): Promise<any[]> {
  return await all<any>(
    `SELECT o.*, u.name AS user_name FROM fiscal_operation_logs o
       LEFT JOIN users u ON u.id = o.user_id AND u.company_id = o.company_id
      WHERE o.company_id = ? ORDER BY o.id DESC LIMIT ?`,
    [companyId, limite],
  );
}

/* ------------------------------ arquivos fiscais ------------------------------ */

function hexId(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(b)
    .map((x) => x.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Grava o conteúdo no D1 (tabela files, com company_id explícito) e cria o
 * vínculo em fiscal_files. BLOB vai direto pelo binding (como uploads.ts).
 */
export async function salvarArquivoFiscal(input: {
  companyId: number;
  userId?: number | null;
  nfseId?: number | null;
  dpsId?: number | null;
  kind: "xml" | "danfse" | "evento";
  mime: string;
  bytes: Uint8Array;
}): Promise<{ fileId: string; fiscalFileId: number }> {
  const fileId = hexId();
  const db = getDb();
  await db
    .prepare(`INSERT INTO files (id, mime, size, data, created_by, company_id) VALUES (?,?,?,?,?,?)`)
    .bind(fileId, input.mime, input.bytes.length, input.bytes, input.userId ?? null, input.companyId)
    .run();
  const fiscalFileId = await insert(
    `INSERT INTO fiscal_files (company_id, nfse_id, dps_id, kind, file_id, mime, size) VALUES (?,?,?,?,?,?,?)`,
    [input.companyId, input.nfseId ?? null, input.dpsId ?? null, input.kind, fileId, input.mime, input.bytes.length],
  );
  return { fileId, fiscalFileId };
}

export async function listarArquivosDaNota(companyId: number, nfseId: number): Promise<any[]> {
  return await all<any>(
    `SELECT id, kind, file_id, mime, size, created_at FROM fiscal_files
      WHERE company_id = ? AND nfse_id = ? ORDER BY id`,
    [companyId, nfseId],
  );
}

/** Leitura isolada por empresa: arquivo de outra empresa é "não encontrado". */
export async function obterArquivoFiscal(
  companyId: number,
  fileId: string,
): Promise<{ mime: string; data: Uint8Array; kind: string; nfseId: number | null; createdAt: string } | null> {
  const row = await one<any>(
    `SELECT f.mime, f.data, ff.kind, ff.nfse_id, ff.created_at
       FROM fiscal_files ff JOIN files f ON f.id = ff.file_id AND f.company_id = ff.company_id
      WHERE ff.company_id = ? AND ff.file_id = ?`,
    [companyId, fileId],
  );
  if (!row) return null;
  return { mime: row.mime, data: toBytes(row.data), kind: row.kind, nfseId: row.nfse_id, createdAt: row.created_at };
}

export function toBytes(data: unknown): Uint8Array {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (Array.isArray(data)) return Uint8Array.from(data as number[]);
  if (ArrayBuffer.isView(data)) {
    const v = data as ArrayBufferView;
    return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  }
  return new Uint8Array(0);
}

export async function atualizarXmlResposta(companyId: number, dpsId: number, xml: string, status: string, extra: Record<string, any> = {}) {
  const sets = ["status = ?", "response_xml = ?", "updated_at = datetime('now','localtime')"];
  const params: any[] = [status, xml];
  for (const [k, v] of Object.entries(extra)) {
    sets.push(`${k} = ?`);
    params.push(v);
  }
  params.push(dpsId, companyId);
  await run(`UPDATE fiscal_dps SET ${sets.join(", ")} WHERE id = ? AND company_id = ?`, params);
}
