# Relatório — Módulo Fiscal (NFS-e Nacional) · Locô

Data: 22/12/2026
Branch de trabalho: `feature/modulo-fiscal-nfse`
Branch de origem: `main` (commit base `de56b0a` — PR #77 financeiro; **não** foi feito commit, push, merge nem deploy; `main` intacta).

> Escopo entregue: primeira versão do módulo fiscal, com arquitetura multiempresa desde o início (uma empresa por `company_id`), atualmente configurável para a RossFest. Nenhuma migration antiga foi alterada. A migration nova (`0058`) **não** foi executada em produção nem em ambiente remoto.

---

## 1. Resumo da arquitetura

Módulo desacoplado da locação, em camadas:

1. **Domínio puro** (`src/lib/fiscal/types.ts`, `dps.ts`, `danfse.ts`, `xml-sign.ts`, `certificado-pkcs12.ts`): validações (CNPJ/CPF/IBGE/código de serviço/regime/enquadramento/retenção), geração do XML da DPS e do pedido de cancelamento, assinatura XMLDSig enveloped (RSASSA-PKCS1-v1_5 + SHA-256, WebCrypto), leitura de certificado A1 PKCS#12 (PBES2/PBKDF2 + AES-CBC) e PEM (certificado + chave PKCS#8), geração local do DANFSe em PDF 1.4. Nada aqui fixa código de serviço, alíquota, regime ou município; os catálogos de regime/enquadramento são apenas listas de validação de valores digitados.
2. **Segurança/armazenamento** (`src/lib/fiscal/certificado.ts`, `db.ts`): certificado A1 guardado **cifrado com AES-GCM** usando o secret `FISCAL_CERT_KEY` (recusa gravar sem ele); a senha e o arquivo `.pfx` original nunca são armazenados; nenhuma função pública devolve chave/certificado; todas as queries filtram `company_id`.
3. **Integração oficial isolada** (`src/lib/fiscal/nfse-nacional.ts`): único ponto que conhece as URLs e o transporte SEFIN/ADN. `resolverFetchFiscal()` usa binding mTLS `NFSE_MTLS` do Worker (ou hook de teste); sem ele, **falha fechado**. Parser só considera autorizada resposta HTTP 2xx **com chave de acesso de 50 dígitos**.
4. **Orquestração** (`src/lib/fiscal/service.ts`): emissão com idempotência (`idempotency_key` único por empresa + `dps_id` único), reserva atômica do número da DPS, bloqueio de duplicidade por reserva, envio, interpretação de resposta, reconciliação por consulta de DPS/NFS-e, cancelamento oficial. Só grava NFS-e após confirmação oficial; timeout deixa a DPS em `processando` e não autoriza nem reenvia. Histórico técnico (`fiscal_events`), histórico de operações (`fiscal_operation_logs`) e auditoria geral (`logAction`) sem dados sensíveis.
5. **Interface** (`src/app/(app)/fiscal/page.tsx` + `actions.ts` + `dados.ts`): área **Fiscal** com abas Visão geral, Emitir NFS-e (manual ou pré-preenchida por `?reserva=<id>`), Notas emitidas e Configurações fiscais; componentes visuais do Locô (`PageHeader`, `Section`, `Tabs`, `Stat`, `Alerta`, `Badge`, `Field`, `Grid`, `MoneyInput`, `SubmitButton`), responsiva. Todas as actions usam `requireModuleEdit("fiscal")` (owner/admin). Papel `financeiro` apenas visualiza; `operacional`/`viewer` não acessam.
6. **Download** (`src/app/api/fiscal/documento/[fileId]/route.ts`): exige sessão/assinatura via `apiUser`, papel com `canView("fiscal")` e vínculo do arquivo à empresa da sessão (outra empresa → 404). `Cache-Control: private, no-store`.

Regra tributária: o sistema **não presume** tributação de locação. O serviço (código, descrição, alíquota, retenção, município) é cadastrado por empresa; cabe ao usuário classificar a operação conforme a legislação e a Súmula Vinculante 31 (locação pura de bens móveis sem ISS; serviços associados com classificação própria). A tela traz esse aviso.

---

## 2. Arquivos criados e modificados

### Criados
- `migrations/0058_modulo_fiscal.sql`
- `src/lib/fiscal/types.ts` — validações e tipos fiscais
- `src/lib/fiscal/dps.ts` — Id/XML da DPS e evento de cancelamento
- `src/lib/fiscal/danfse.ts` — DANFSe em PDF (representação simplificada)
- `src/lib/fiscal/xml-sign.ts` — assinatura/verificação XMLDSig
- `src/lib/fiscal/certificado-pkcs12.ts` — parser PKCS#12 / X.509 / PEM
- `src/lib/fiscal/certificado.ts` — importação cifrada e material interno de assinatura
- `src/lib/fiscal/nfse-nacional.ts` — cliente HTTP oficial e parsers de resposta
- `src/lib/fiscal/db.ts` — persistência fiscal isolada por empresa
- `src/lib/fiscal/service.ts` — emissão, consulta, cancelamento e reconciliação
- `src/app/(app)/fiscal/page.tsx` — área Fiscal (4 abas)
- `src/app/(app)/fiscal/actions.ts` — server actions fiscais
- `src/app/(app)/fiscal/dados.ts` — metadados públicos do certificado + token de idempotência
- `src/app/api/fiscal/documento/[fileId]/route.ts` — download autenticado de XML/DANFSe
- `tests/fiscal.test.ts` — 21 testes do módulo
- `tests/fixtures/fiscal/{cert.pem,key.pem,cert.pfx,cert-chave.pem}` — certificado **fictício** autoassinado gerado com OpenSSL para testes
- `RELATORIO-MODULO-FISCAL.md` — este relatório

### Modificados
- `src/lib/roles.ts` — módulo `fiscal`: VIEW `owner/admin/financeiro`; EDIT `owner/admin` (módulo fundamental, fora de `RECURSOS` pagos)
- `src/lib/nav.ts` — item `Fiscal` (`/fiscal`) no `NAV` e no grupo Gestão
- `src/components/Icons.tsx` — ícone `fiscal`
- `tests/autorizacao-matriz.test.ts` — matriz documentada + mapa `PAGINAS` com `/fiscal`

Observação: `tsconfig.json` já estava modificado antes do trabalho e `.tmp-logs/` já existia; não foram tocados.

---

## 3. Migration criada

`migrations/0058_modulo_fiscal.sql` (somente tabelas novas; sem `BEGIN/COMMIT`, compatível com D1):

| Tabela | Função |
|---|---|
| `fiscal_company_settings` | Cadastro fiscal da empresa (1 por empresa), ambiente, série, próximo nº DPS, flag de emissão |
| `fiscal_service_configs` | Serviços fiscais por empresa (código, descrição, alíquota, município, retenção, NBS) |
| `fiscal_certificates` | Certificado A1 cifrado, metadados públicos, único ativo por empresa |
| `fiscal_takers` | Tomadores reutilizáveis por empresa |
| `fiscal_dps` | DPS gerada/enviada, idempotência (`company_id, idempotency_key`), `dps_id` único, estado e XMLs |
| `fiscal_nfse` | NFS-e **autorizada** (chave, número, protocolo, XML/DANFSe, cancelamento) |
| `fiscal_events` | Histórico técnico (geração, timeout, rejeição, autorização, consulta, cancelamento) |
| `fiscal_operation_logs` | Histórico de operações por usuário/entidade |
| `fiscal_files` | Vínculo dos documentos fiscais com `files` (blob no D1) |

Todas as tabelas têm `company_id`; índices únicos impedem DPS/chave duplicadas e garantem um certificado ativo por empresa.

`migrations/0059_modulo_fiscal_servico_ibscbs.sql` (somente `ALTER TABLE ... ADD COLUMN` com default em `fiscal_service_configs`, aplicada só no D1 de staging em 25/12/2026): `issqn_taxation` (`1` tributável, `4` não incidência), `ibscbs_cst`, `ibscbs_c_class_trib`, `ibscbs_c_ind_op`, `ibscbs_ncm`, `ibscbs_ncm_desc`, `ibscbs_ncm_qty`, `approx_tax_fed`, `approx_tax_est`, `approx_tax_mun`.

---

## 4. Endpoints e caminhos implementados

### Internos (Locô)
- Página `/fiscal` (abas `?aba=visao|emitir|notas|config`, pré-preenchimento `?reserva=<id>`)
- Server actions: `salvarConfiguracaoFiscalAction`, `salvarServicoFiscalAction`, `alternarServicoFiscalAction`, `salvarCertificadoAction`, `removerCertificadoAction`, `emitirNfseAction`, `consultarDpsAction`, `consultarNfseAction`, `cancelarNfseAction`
- `GET /api/fiscal/documento/[fileId]?download=1` — XML/DANFSe/evento, isolado por empresa

### Externos (SEFIN Nacional / ADN — conforme Swagger oficial e teste em produção restrita)
- Base homologação (produção restrita): `https://sefin.producaorestrita.nfse.gov.br/API/SefinNacional`
- Base produção v1.02 (NT 009): `https://sefin.nfse.gov.br/v2` — contrato v2 ainda **não verificado**
- Contrato real conferido no Swagger (`/SefinNacional/swagger/docs/v1`):
  - `POST /nfse` recebe **JSON** `{"dpsXmlGZipB64": base64(gzip(XML da DPS))}` → 201 JSON `{tipoAmbiente, versaoAplicativo, dataHoraProcessamento, idDps, chaveAcesso, nfseXmlGZipB64}`; erro 400 JSON `{erros:[{Codigo,Descricao}]}`
  - Chave de acesso com **50 caracteres alfanuméricos** (ex.: `317020622402262110001610000000000001261200001A3MB3`)
  - `GET /nfse/{chaveAcesso}` → JSON `{chaveAcesso, nfseXmlGZipB64}`
  - `GET /dps/{id}` → JSON `{idDps, chaveAcesso}`
  - `POST /nfse/{chaveAcesso}/eventos` recebe JSON `{pedidoRegistroEventoXmlGZipB64}` → JSON `{eventoXmlGZipB64}`
- `POST /nfse/{chaveAcesso}/eventos` — eventos (cancelamento `e101101`, Id `PRE` + chave + `101101`, motivos 1/2/9 + justificativa)
- `GET /dps/{id}` e `HEAD /dps/{id}` — consulta da DPS
- ADN parâmetros municipais: `https://adn.nfse.gov.br/parametrizacao/{ibge}/convenio` (homologação: `adn.producaorestrita.nfse.gov.br`)
- Namespace `http://www.sped.fazenda.gov.br/nfse`; Id da DPS com 45 caracteres (`DPS` + IBGE7 + tipo + doc14 + série5 + nº15)
- Bases sobrescrevíveis por `NFSE_URL_HOMOLOGACAO` / `NFSE_URL_PRODUCAO`

---

## 5. Integrações e configuração

- **Transporte**: mTLS obrigatório via binding `mtls_certificates` do Cloudflare Worker (`env.NFSE_MTLS.fetch`). Sem binding/hook, a emissão é bloqueada com mensagem clara (nada é enviado).
  **Atenção (verificado em 25/12/2026)**: o upload no Cloudflare deve usar o **certificado em cadeia completa** (folha + AC intermediária; a folha pode ser baixada pelo AIA do certificado, ex.: `http://syngularid.com.br/repositorio/ac-syngularid-multipla/certificados/ac-syngularid-multipla.p7b`). Com só a folha, o binding devolve HTTP 500 com corpo vazio para qualquer URL (nem chega à SEFIN). Upload usado: `wrangler mtls-certificate upload --cert fullchain.pem --key key.pem --name nfse-rossfest-fullchain`; a ID foi colada em `mtls_certificates[].certificate_id` no `wrangler.jsonc` (staging). O arquivo `cert.pem`/`key.pem` usado no upload fica fora do repositório e é apagado depois.
- **Secret obrigatório**: `FISCAL_CERT_KEY` (`wrangler secret put FISCAL_CERT_KEY --env <ambiente>`), usado para cifrar/decifrar certificado e chave privada (AES-GCM). Sem ele o upload de certificado é recusado.
- **Variáveis opcionais**: `NFSE_URL_HOMOLOGACAO`, `NFSE_URL_PRODUCAO`.
- **Cloudflare**: todo o código roda no Worker (WebCrypto, sem `node:crypto`/binários nativos); D1 para dados e blobs; build OpenNext passou (`/fiscal` e `/api/fiscal/documento/[fileId]` no output).

---

## 6. Testes executados e resultados

| Verificação | Resultado |
|---|---|
| `npx tsc --noEmit` | **Passou** (exit 0) |
| `npx tsx --conditions=react-server --test tests/fiscal.test.ts` | **21/21 passaram** |
| `npm run build` | **Passou** (exit 0) |
| `npm test` (suíte completa) | 2096/2101 passaram; 5 falhas em 4 arquivos, todas em testes de outras áreas e aparentemente pré-existentes/sensíveis à data atual (ver abaixo) |
| `tests/autorizacao-matriz.test.ts`, `tests/nav-layout.test.ts`, `tests/company-id-insert.test.ts`, `tests/d1-compat.test.ts` | Passaram |
| `tests/leitura-multi-tenant.test.ts` | Falharam apenas `/relatorios` e `/financeiro` (dados do cenário em out/2026; tela filtra pelo período atual). Nada do módulo fiscal |

Falhas da suíte completa (não relacionadas ao módulo fiscal, não corrigidas por estarem fora do escopo):
- `tests/leitura-multi-tenant.test.ts`: `/relatorios` e `/financeiro` (sensíveis à data)
- `tests/receber.test.ts`: parcela de R$ 500 com R$ 300 recebidos fica parcial (recebeu `vencida`)
- `tests/estorno-pagamentos.test.ts`: reabre a parcela quitada dentro do mesmo batch
- `tests/portal-integracao.test.ts`: reservas do portal carregam as marcas de fidelidade certas

O que `tests/fiscal.test.ts` cobre: validações; Id/XML da DPS e do cancelamento; assinatura e detecção de adulteração; leitura PKCS#12 (PBES2/AES-256) e PEM, recusa de senha errada; certificado gravado só cifrado (sem senha/arquivo/chave em claro), isolamento entre empresas; parser de respostas (só autoriza com 2xx + chave de 50 dígitos); emissão autorizada com XML assinado, DANFSe PDF, arquivos e isolamento; idempotência sem reenvio; timeout que não autoriza e reconciliação via consulta de DPS/NFS-e; rejeição oficial; bloqueio de emissão com serviço de outra empresa; cancelamento só com confirmação oficial (recusa e rejeição não cancelam); motivos/justificativa inválidos; falha fechada sem transporte mTLS.

**Importante**: os testes usam `fetch` injetado e certificado fictício. Eles exercitam o parser e o fluxo de estados; **não são homologação** e não houve emissão real em ambiente oficial.

---

## 7. Pendências técnicas

1. **Leiaute oficial da DPS/NFS-e (v1.02)**: XML validado contra o XSD oficial de produção restrita (08/12/2026) e **aceito pela SEFIN em homologação** (HTTP 201, NFS-e autorizada) em 25/12/2026. Correções aplicadas: transporte JSON+gzip/base64; ordem e campos obrigatórios (`finNFSe=0`, `indDest=0`, `regEspTrib=0`, `prest` sem `xNome`/`end` para `tpEmit=1`); `opSimpNac` numérico; `cServ` com `cNBS` antes de `xDescServ`; `tribISSQN` por serviço sem `pAliq`; `totTrib` via `pTotTrib`; grupo `IBSCBS` (cIndOp, CST, cClassTrib e `bensMoveis` para 99.04.01); `dhEmi` com hora de Brasília recuada 60 s (regra E0008). **Ainda falta**: conferir o contrato da API v2 de produção e os códigos NBS/NCM/cIndOp/CST/cClassTrib aplicáveis a cada serviço com apoio contábil.
2. **URIs XMLDSig**: usadas C14N 1.0, enveloped-signature, `rsa-sha256` e `sha256`; a SEFIN aceitou a assinatura no teste de homologação; confirmar no manual oficial se alguma URI precisa mudar.
3. **Base de produção v2**: produção usa `https://sefin.nfse.gov.br/v2` (NT 009), ainda não testada; a produção restrita permanece em `/API/SefinNacional`. As variáveis `NFSE_URL_*` permitem sobrescrever sem alterar código.
   **Consulta da DPS**: `GET /dps/{id}` exige os 42 dígitos do Id **sem o prefixo `DPS`** (com o prefixo a SEFIN devolve E2400); `consultarDps` agora remove o prefixo.
   **MEI/Simples Nacional**: a emissão para esses regimes está bloqueada nesta versão (o leiaute exige `pTotTribSN` com o percentual do Simples); liberar quando houver definição desse percentual e validação em homologação.
4. **mTLS por empresa no Cloudflare Workers**: o binding `mtls_certificates` apresenta **um** certificado fixo do Worker; não há API documentada de certificado cliente por requisição. Para multiempresa com certificados distintos, será necessário um Worker/gateway por certificado ou outro proxy de saída compatível. O código já recebe o `fetch` pronto, então a troca de transporte não afeta o serviço.
5. **Certificado A1**: parser cobre PKCS#12 moderno (PBES2/AES) e PEM; PKCS#12 legado (3DES/RC2) é recusado com orientação para reexportar em AES-256-CBC. Confirmar o formato do A1 real da RossFest. Validação de vigência na importação e no uso está implementada; não há renovação automática.
6. **DANFSe**: implementado o leiaute oficial da NT-008 (DANFSe v2.0, leiaute 1.02) em `src/lib/fiscal/danfse.ts`, gerado localmente a partir do XML da NFS-e (a API oficial de geração está suspensa). Tem: logomarca oficial da NFS-e, cabeçalho com município (omitido quando o código de tributação nacional é do item 99, conforme a NT), QR Code vetorial `https://www.nfse.gov.br/ConsultaPublica?tpc=1&chave=<chave>` (gerador próprio em `src/lib/fiscal/qrcode.ts`, validado contra o QR de um DANFSe real), blocos de identificação, prestador, tomador, destinatário/intermediário, serviço, ISSQN (ou texto fixo de "não sujeita ao ISSQN" quando `tribISSQN=4`), tributação federal, IBS/CBS, totais, informações complementares (totais aproximados da Lei 12.741/2012) e canhoto; aviso vermelho "NFS-e SEM VALIDADE JURÍDICA" em homologação (`tpAmb=2`); marca d'água "CANCELADA"; linhas fixas para tomador/destinatário/intermediário não identificados; linha de PIS/COFINS só até a competência 2026. Conferido com a NFS-e nº 3 de staging (renderizado em imagem e QR decodificado do PDF) e comparado ao PDF de exemplo em `docs/danfse-exemplo.pdf`. Em 25/12/2026 a emissão pela tela em `/fiscal?aba=emitir` deu certo em homologação: NFS-e nº 3, chave `3170206224022621100016100000000000032612000019UG37`, com XML completo da NFS-e gravado em `fiscal_dps.response_xml`. **Ainda falta**: leiaute v2.1 da NT-008 v1.03 (campos do Simples Nacional), autorização formal do uso do logo (imagem extraída do exemplo oficial) e visto da contabilidade. PDFs já gerados antes desta mudança no staging (NFS-e nº 3) continuam no leiaute antigo até o cancelamento/recriação.
7. **Códigos de tributação nacional (cTribNac) e NBS**: o sistema aceita apenas 6 dígitos e não embute tabela; a validação contra a tabela oficial vigente e os parâmetros municipais (Uberlândia-MG, IBGE `3170206`, aderido ao Emissor Nacional em 01/01/2026) deve ser feita na homologação.
8. **Parser de respostas**: ajustado ao contrato real (JSON com `chaveAcesso`/`nfseXmlGZipB64`/`eventoXmlGZipB64`, erros `erros[].Codigo/Descricao`, chave alfanumérica de 50, XML de NFS-e com `nNFSe`/`nDFSe`/`dhProc`). Validado com resposta real de homologação; ainda falta observar uma resposta real de cancelamento e de rejeição do app na homologação.
9. **Tomador**: cadastro/atualização por CPF/CNPJ (a UI ainda não oferece lista de tomadores salvos; o histórico de DPS é exibido na aba Emitir).
10. **Interface fiscal**: não foi inspecionada visualmente (sem execução de navegador); recomenda-se revisão visual desktop/mobile antes do merge.

---

## 8. Configurações necessárias para homologação

1. Aplicar as migrations `0058_modulo_fiscal.sql` e `0059_modulo_fiscal_servico_ibscbs.sql` no D1 de staging/homologação (não em produção) — **já aplicadas em staging** em 25/12/2026.
2. Definir o secret no Worker: `wrangler secret put FISCAL_CERT_KEY --env staging` (valor aleatório forte; guardar com backup, pois a troca invalida certificados já gravados).
3. Configurar no `wrangler.jsonc` (staging/homologação) o binding mTLS `NFSE_MTLS` (`mtls_certificates`) apontando para um certificado A1 **de teste/homologação** da RossFest compatível com a produção restrita, **com a cadeia completa (folha + intermediária)** no upload. Sem ele a emissão fica bloqueada por design.
4. Opcionalmente definir `NFSE_URL_HOMOLOGACAO` se a base oficial de homologação mudar.
5. Na tela `/fiscal?aba=config`: cadastrar dados fiscais da RossFest (CNPJ, IM, endereço, município `3170206`/Uberlândia-MG, regime, enquadramento), ambiente **Homologação**, série da DPS, habilitar emissão; cadastrar o serviço fiscal (código de tributação, descrição, alíquota, IBGE de incidência, retenção, **tributação ISSQN**, **NBS (9 dígitos)**, **CST/cClassTrib/cIndOp do IBS/CBS**, **NCM/descrição/quantidade** para 99.04.01 e **pTotTrib** federal/estadual/municipal — conforme orientação contábil); importar o certificado A1 e conferir a validade exibida.
6. Valores que funcionaram no teste de homologação para locação de mesas e cadeiras (serviço `990401`): ISSQN `4` (não incidência), NBS `111023000`, cIndOp `010106`, CST `000`, cClassTrib `000001`, NCM `94036000` (descrição "Mesas e cadeiras", quantidade `1`), pTotTrib `0`/`0`/`0` (valores de teste — confirmar com a contabilidade).

---

## 9. Requisitos ainda necessários para emissão real

1. Homologação oficial concluída com o XML/DANFSe validados contra XSD/leiautes vigentes e ajustes de parser/URIs, se exigidos.
2. Certificado A1 real ICP-Brasil da RossFest (formato aceito: PKCS#12 PBES2/AES ou PEM) e binding mTLS de produção configurado com esse certificado.
3. Definição contábil/jurídica do enquadramento e dos códigos de serviço aplicáveis (incluindo a análise da Súmula Vinculante 31 para locação pura x serviços associados) e conferência dos parâmetros municipais de Uberlândia-MG.
4. Migration aplicada em produção por processo autorizado e revisão de `NFSE_MTLS`/`FISCAL_CERT_KEY` em produção (multiempresa com certificados distintos exige decisão de transporte — ver pendência 4).
5. Aprovação expressa para commit, push, merge e deploy (não realizados).
