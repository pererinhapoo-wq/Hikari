# Hikari Principal — Reestruturação Kitsu → 4 Bancos Turso

> **Status desta fase:** Preparação, implementação com `DRY-RUN` por padrão, integração de leitura e testes automatizados concluídos localmente. **Nenhuma exclusão ou importação real foi executada nos bancos de produção.**

---

## 1. Auditoria e Classificação dos Arquivos Atuais

| Arquivo / Workflow | Classificação | Justificativa / Ação |
| --- | --- | --- |
| `src/lib/turso-entities.ts` | **Manter** | Cliente libSQL isolado para `hikari-entities` (`TURSO_ENTITIES_DATABASE_URL` / `TURSO_ENTITIES_AUTH_TOKEN`), sem fallback. |
| `src/lib/turso-entities-schema.server.ts` | **Manter** | Define as 9 tabelas de entidades e 6 índices em `hikari-entities`, sem FK cross-DB para `catalog_anime`. |
| `src/lib/turso-catalog.ts` | **Manter** | Clientes de `legacy`, `primary` (`hikari-catalog`), `episodes` (`hikari-episodes`) e `public_read` (`hikari-public-read`). |
| `src/lib/turso-catalog-config.ts` | **Manter (com ressalva)** | Mantido intacto para não quebrar `turso-catalog-primary.test.ts` (`14` tabelas esperadas). **Atenção:** ainda exige as 9 tabelas de entidade (`0006_turso_catalog_entities`) em `hikari-catalog`; ver seção 5. |
| `src/lib/turso-schema.server.ts` | **Manter (com ressalva)** | Mantido intacto nesta fase (sem `DROP`/`ALTER`). O novo importador **não** grava entidades em `hikari-catalog`. |
| `src/lib/turso-public-read.server.ts` | **Modificar** | Já é desacoplado de Neon/HIKARI ADMIN (lê somente `hikari-catalog` + `hikari-episodes`). Adicionado `planPublicReadReconcile` (somente leitura) para prévia DRY-RUN. |
| `src/lib/turso-catalog-read.server.ts` | **Manter** | Adaptador de leitura dos bancos split (`hikari-catalog`, `hikari-episodes`, `hikari-public-read`). |
| `src/lib/turso-entities-read.server.ts` | **Criar (Novo)** | Leitor exclusivo de `hikari-entities` com enriquecimento de metadados de anime em memória via `hikari-catalog` (zero JOIN cross-DB, zero HTTP externo). |
| `src/lib/entity-works.server.ts` | **Criar (Novo)** | Server functions TanStack Start (`fetchStudioWorksFromDb`, `fetchPersonWorksFromDb`, `fetchCompanyWorksFromDb`) sobre `hikari-entities`. |
| `src/lib/entity-works.ts` | **Modificar** | Prioriza `hikari-entities` via server function; só mantém fallback legado se o banco de entidades não estiver configurado/disponível (preserva testes existentes). |
| `src/lib/api.ts` | **Modificar** | Adiciona caminho Turso-first (`hikari-entities` em créditos; `hikari-catalog` + `hikari-episodes` em detalhes `kitsu-*` quando em modo `split`). Não altera calendário, Episódios de Hoje, banner automático nem pipeline de imagens. |
| `src/lib/anime-identity.ts` | **Manter** | Reaproveitado para normalização de títulos (`normalizeIdentityTitle`). Rotinas Postgres permanecem para fluxos legados de perfil/progresso. |
| `src/lib/season-banner.ts` | **Manter** | Fora do escopo (banner automático). |
| `src/lib/taizen-calendar.server.ts` | **Manter** | Fora do escopo (calendário/agendamento). |
| `src/lib/kitsu-import/*` | **Criar (Novo)** | Novo cliente Kitsu paginado, mapper 4-DB, importador com DRY-RUN padrão, substituição segura de conteúdo e validador de consistência cruzada. |
| `scripts/import-kitsu-four-db.ts` | **Criar (Novo)** | CLI do novo importador Kitsu → 4 DBs (DRY-RUN por padrão; exige `--execute --confirm`). |
| `scripts/replace-turso-content.ts` | **Criar (Novo)** | CLI separado de limpeza segura de conteúdo (DRY-RUN por padrão; exige `--execute --confirm --target-confirm=FOUR_DBS`). |
| `scripts/provision-turso-entities.ts` | **Manter** | Provisionamento idempotente de schema de `hikari-entities`. |
| `scripts/verify-turso-entities-integrity.ts` | **Manter** | Verificação read-only de integridade de `hikari-entities`. |
| `scripts/provision-turso-split.ts` | **Manter (com ressalva)** | Ainda aplica `v6` (`0006_turso_catalog_entities`) em `hikari-catalog`. Revisar após aprovação da remoção lógica da duplicação. |
| `scripts/check-turso-split.ts` | **Manter** | Validação de readiness dos bancos split. |
| `scripts/audit-hikari-new-turso-inventory.mjs` | **Manter** | Inventário dos 4 novos bancos Turso. |
| `scripts/sync-turso-catalog.ts` | **Substituir (não usar)** | Loader legado dependente de `HIKARI_ADMIN_DATABASE_URL`. Mantido apenas até aprovação formal de remoção. |
| `src/lib/turso-split-initial-load.server.ts` | **Substituir (não usar)** | Loader legado com `sourceOrigin: "HIKARI_ADMIN_DATABASE_URL"`. Mantido apenas até aprovação formal de remoção. |
| `src/lib/turso-sync.server.ts` | **Substituir (não usar como origem)** | Sync legado Neon/Admin → Turso. Mantido por referência de testes existentes (`turso-public-read.test.ts`). |
| `scripts/anilist-sync.mjs` / `src/routes/api-anilist.ts` | **Remover futuramente (após aprovação)** | Dependência AniList — **não** utilizado pela nova importação Kitsu. Não removido ainda para evitar quebra antes da migração real. |
| `.github/workflows/sync-turso-catalog.yml`, `sync-turso-catalog-dry-run.yml`, `load-turso-split-initial.yml`, `audit-hikari-entities-data.yml` | **Substituir futuramente** | Workflows ligados a Neon/HIKARI ADMIN. Não executados nesta fase. |
| `.github/workflows/provision-turso-entities.yml`, `verify-turso-entities.yml`, `validate-turso-catalog-read.yml`, `validate-turso-home-queries.yml`, `validate-turso-split.yml`, `audit-hikari-new-turso-inventory.yml` | **Manter** | Workflows úteis aos 4 novos bancos Turso. |

---

## 2. Mapeamento Completo Kitsu JSON:API → 4 Bancos Turso

### Convenção de IDs Canônicos
- **Anime (`catalog_anime.id`):** `kitsu-{kitsuId}` (ex.: `kitsu-1`), consistente com `mapKitsuSlim` em `src/lib/api.ts`.
- **Personagem (`catalog_character.id`):** `kitsu-char-{kitsuCharacterId}`
- **Pessoa / Dublador / Staff (`catalog_person.id`):** `kitsu-person-{kitsuPersonId}`
- **Estúdio (`catalog_studio.id`):** `kitsu-studio-{kitsuProducerId}`
- **Empresa (`catalog_company.id`):** `kitsu-company-{kitsuProducerId}`
- **Temporada (`catalog_season`):** `(animeId, 1)` (Kitsu não agrupa múltiplas temporadas em uma única entidade `anime`)
- **Episódio (`catalog_episode.id`):** `kitsu-ep-{kitsuId}-{episodeNumber}`, consistente com `fetchKitsuEpisodesByKitsuId` em `src/lib/api.ts`.

### Banco 1 — `hikari-catalog`
| Tabela | Coluna | Origem Kitsu |
| --- | --- | --- |
| `catalog_anime` | `id` | `kitsu-${data.id}` |
| `catalog_anime` | `kitsuId` | `Number(data.id)` |
| `catalog_anime` | `malId` | `mappings` onde `externalSite === "myanimelist/anime"` (ou `null`) |
| `catalog_anime` | `anilistId` | `mappings` onde `externalSite === "anilist/anime"` (ou `null`) |
| `catalog_anime` | `title` | `attributes.canonicalTitle \|\| titles.en_jp \|\| titles.en \|\| titles.ja_jp` |
| `catalog_anime` | `titleRomaji` | `attributes.titles.en_jp \|\| canonicalTitle` |
| `catalog_anime` | `titleEnglish` | `attributes.titles.en \|\| titles.en_us \|\| null` |
| `catalog_anime` | `titleNative` | `attributes.titles.ja_jp \|\| null` |
| `catalog_anime` | `cover` | `posterImage.large \|\| original \|\| medium \|\| small \|\| null` |
| `catalog_anime` | `banner` | `coverImage.large \|\| original \|\| small \|\| null` |
| `catalog_anime` | `synopsis` | `stripHtml(synopsis \|\| description)` |
| `catalog_anime` | `format` | `attributes.subtype.toUpperCase()` |
| `catalog_anime` | `status` | `current→RELEASING`, `finished→FINISHED`, `unreleased/tba→NOT_YET_RELEASED`, `upcoming→NOT_YET_RELEASED` |
| `catalog_anime` | `episodesCount` | `attributes.episodeCount \|\| null` |
| `catalog_anime` | `year` | Ano UTC de `attributes.startDate` |
| `catalog_anime` | `season` | Derivado do mês UTC de `attributes.startDate` (`WINTER`/`SPRING`/`SUMMER`/`FALL`) |
| `catalog_anime` | `genres` | JSON array único de `included` (`genres.name` + `categories.title`) |
| `catalog_anime` | `trailerId` | `attributes.youtubeVideoId \|\| null` |
| `catalog_anime` | `score` | `Math.round(Number(attributes.averageRating))` (0–100) ou `null` |
| `catalog_anime` | `popularity` | `attributes.userCount \|\| null` |
| `catalog_anime` | `trending` | `null` (Kitsu `/trending/anime` é ranking efêmero separado) |
| `catalog_anime` | `country_of_origin` | `null` (não fornecido pela API `/anime` do Kitsu) |
| `catalog_anime` | `title_norm` / `search_blob` | Normalizados a partir dos títulos e aliases |
| `anime_alias` | `anime_id`, `alias`, `alias_norm` | `abbreviatedTitles` + títulos alternativos (`en_jp`, `en`, `en_us`, `ja_jp`, `canonicalTitle`) |
| `catalog_anime_id_alias` | `old_id`, `current_id`, `kitsu_id`, `mal_id`, `anilist_id` | Mapeia `String(kitsuId)` → `kitsu-${kitsuId}` (preserva links diretos por ID numérico) |

> **Regra obrigatória:** **Nenhum** registro de personagem, dublador, pessoa, estúdio ou empresa é gravado em `hikari-catalog`.

### Banco 2 — `hikari-entities`
Endpoints Kitsu paginados via `links.next`:
- `GET /anime/{id}/characters?page[limit]=20&include=character,voices.person`
- `GET /anime/{id}/staff?page[limit]=20&include=person`
- `GET /anime/{id}/productions?page[limit]=20&include=company`

| Tabela | Origem Kitsu |
| --- | --- |
| `catalog_character` | `included[type="characters"]`: `id`, `canonicalName \|\| name`, `names.ja_jp`, `image`, `description` |
| `anime_character` | `data[type="animeCharacters"]`: `animeId`, `characterId`, `role` (`main` / `supporting` / `background`) |
| `catalog_person` | `included[type="people"]`: `id`, `name`, `image`, `description` (`biography`) |
| `character_voice_actor` | `included[type="castings"]` (via `relationships.voices`): `animeId`, `characterId`, `personId`, `language` (mapeado de `locale`) |
| `anime_staff` | `data[type="animeStaff"]`: `animeId`, `personId`, `role` |
| `catalog_studio` | `included[type="producers"]` quando `production.role === "studio"`: `id`, `name` |
| `anime_studio` | `data[type="animeProductions"]` com `role === "studio"`: `animeId`, `studioId`, `isMain` |
| `catalog_company` | `included[type="producers"]` quando `production.role` ∈ `producer`/`licensor`/`distributor` |
| `anime_company` | `data[type="animeProductions"]` com `role` ∈ `producer`/`licensor`/`distributor` |

### Banco 3 — `hikari-episodes`
Endpoint Kitsu paginado via `links.next`:
- `GET /anime/{id}/episodes?page[limit]=20&sort=number`

| Tabela | Origem Kitsu |
| --- | --- |
| `catalog_season` | `(animeId, 1, "Temporada 1", 0)` |
| `catalog_episode` | `id`, `animeId`, `seasonNumber=1`, `number`, `title`, `duration` (`"${length} min"`), `synopsis`, `published=1`, `publishedAt=airdate \|\| null`. **Colunas `videoUrl`..`videoUrl5`, `audio`, `opening_*`, `badge_*` NÃO são inventadas e preservam valores existentes em `ON CONFLICT DO UPDATE`.** |
| `episode_sources` | **Não fornecido pelo Kitsu.** Preservado intacto durante reimportações e na limpeza segura por padrão. |

### Banco 4 — `hikari-public-read`
Reconstruído exclusivamente a partir de `hikari-catalog` + `hikari-episodes` via `src/lib/turso-public-read.server.ts`:
- `public_anime_projection`
- `public_episode_projection`
- `public_anime_alias_projection`

Zero dependência de Neon, HIKARI ADMIN ou APIs externas.

---

## 3. Relatório de Cobertura da API Kitsu

### Disponível no Kitsu
- Catálogo paginado de animes (`/anime` com `links.next`, `page[limit]=20`).
- Títulos (`canonicalTitle`, `en_jp`, `en`, `en_us`, `ja_jp`) e `abbreviatedTitles`.
- Mapeamentos externos (`/mappings` — inclui `myanimelist/anime` e `anilist/anime` quando cadastrados no Kitsu).
- Sinopse, formato (`subtype`), status, contagem de episódios, `startDate`, `averageRating`, `userCount`, `youtubeVideoId`.
- Gêneros e categorias (`genres`, `categories`).
- URLs de imagem (`posterImage`, `coverImage`, `character.image`, `person.image`).
- Personagens, papéis (`main`/`supporting`/`background`), dubladores (`voices.person`) e `locale`.
- Equipe técnica (`animeStaff`) e papéis (`role`).
- Estúdios e empresas (`animeProductions` + `producers`).
- Episódios (`number`, `canonicalTitle`/`titles`, `synopsis`, `length`, `airdate`).

### Não disponível no Kitsu (gravado como `null` / preservado)
- **URLs de reprodução / streaming do Hikari** (`videoUrl`..`videoUrl5`, `episode_sources`).
- **Status de dublagem PT-BR própria do Hikari** (`audio`).
- **Tempos de abertura** (`opening_start_seconds`, `opening_end_seconds`) e selos (`badge_*`).
- **`country_of_origin`** no recurso `/anime`.
- **`logoUrl` e `website`** de empresas/estúdios (`producers` no Kitsu fornece essencialmente `name`).
- **`establishedYear` e `description`** de estúdios.
- **`nativeName`** de pessoas (`people` no Kitsu não separa consistentemente nome nativo).
- **Hierarquia nativa de múltiplas temporadas** (Kitsu modela cada temporada como uma entrada `anime` separada; por isso o mapeamento usa `seasonNumber = 1`).
- **Ranking `trending` persistente** (`/trending/anime` é uma janela volátil separada).
- **Data exata de lançamento em `catalog_episode.publishedAt` quando `airdate` está ausente.**

### Relações não reconstruíveis automaticamente apenas via Kitsu
- Mapeamento `season 1 -> season 2` com `seasonNumber > 1` em uma mesma obra Hikari (sem `mediaRelations` equivalentes hierarquizados como temporadas numéricas).
- Papéis de `animeProductions` fora de `studio`/`producer`/`licensor`/`distributor` (contabilizados no relatório de cobertura em `unmappedProductionRoles`, sem inventar categoria).
- Registros sem `malId`/`anilistId` nos `mappings` do Kitsu permanecem apenas com `kitsuId`.
- Vinculação automática de `episode_sources` existentes a novos IDs de episódio caso os IDs legados não sigam `kitsu-ep-{kitsuId}-{number}`.

---

## 4. Processo Controlado de Backup, Substituição Integral e Reconstrução

1. **Backup verificável com restauração isolada (obrigatório antes de `--execute`):**
   - `npx tsx --tsconfig tsconfig.kitsu-test.json scripts/backup-kitsu-four-db.ts --execute --output-dir=./backups/<lote>`
   - Exporta dumps lógicos somente leitura dos 4 bancos, restaura cada um em SQLite temporário isolado, valida estruturas/`_turso_migrations`/FTS5/contagens e gera `*.restore.json` + `manifest.json` apenas se os 4 passarem.
   - `verifyManifestAndRestoreEvidenceFiles()` recalcula SHA-256 dos 8 arquivos e valida o conteúdo das evidências antes de qualquer conexão Turso.
2. **Etapa 1 — Limpeza integral de conteúdo (pós-aprovação):**
   - Dry-run: `npx tsx --tsconfig tsconfig.kitsu-test.json scripts/replace-turso-content.ts --dry-run --mode=full-replace`
   - Execução real: `npx tsx --tsconfig tsconfig.kitsu-test.json scripts/replace-turso-content.ts --execute --confirm --target-confirm=FOUR_DBS --mode=full-replace --backup-manifest=./backups/<lote>/manifest.json`
   - Apaga **todos** os registros de conteúdo dos 4 bancos (incluindo `episode_sources` e tabelas legadas de entidade em `hikari-catalog`) em ordem filho → pai, preservando schemas, tabelas, índices, triggers, `catalog_anime_fts` e `_turso_migrations`.
   - Bloqueia `--only` em `--mode=full-replace --execute`.
3. **Etapa 2 — Importação completa do Kitsu (pós-aprovação):**
   - Dry-run completo: `npx tsx --tsconfig tsconfig.kitsu-test.json scripts/import-kitsu-four-db.ts --dry-run`
   - Execução real: `npx tsx --tsconfig tsconfig.kitsu-test.json scripts/import-kitsu-four-db.ts --execute --confirm --backup-manifest=./backups/<lote>/manifest.json --checkpoint=.kitsu-import-checkpoint.json --report=kitsu-import-report.json --rebuild-public-read`
   - Bloqueia `--skip-entities`, `--skip-episodes`, `--max-pages`, `--anime-ids` e retomada de checkpoint parcial em `--execute`.
   - Segue `links.next` sem limite silencioso de 500 páginas (teto de segurança 5.000 + detecção de ciclos).
   - Registra `partialCommitState` se um banco primário confirmar e outro falhar, impedindo reconstrução de `hikari-public-read`.
4. **Reconstrução do Public Read e Auditoria:**
   - Reconstrói `hikari-public-read` exclusivamente a partir de `hikari-catalog` + `hikari-episodes` em transação única **somente** após os 3 bancos primários concluírem sem erros.
   - Executa verificação cruzada dos 4 bancos (`validateFourDbConsistency`), incluindo órfãos de aliases/entidades/episódios, FTS5 (órfãos, duplicatas e `integrity-check`) e preservação estrutural.

---

## 5. Limitações, Pendências e Riscos Conhecidos

1. **Ausência de `.git` no workspace:** Não foi possível criar a branch `feature/kitsu-four-db-import` localmente porque o repositório importado não contém diretório `.git`.
2. **Imagens ainda hospedadas em CDN externa:** O Kitsu retorna URLs hospedadas em `media.kitsu.app`. Persistir URLs nos bancos **não** elimina a dependência externa das imagens — para independência total de mídia é necessário um pipeline separado de espelhamento em R2/ImageKit.
3. **Duplicação estrutural legada em `hikari-catalog` (`0006_turso_catalog_entities`):** O schema atual de `hikari-catalog` ainda declara as 9 tabelas de entidades (`TURSO_CATALOG_PRIMARY_ENTITY_TABLES`). Nenhum registro é escrito nelas pelo novo importador e `validateFourDbConsistency` acusa qualquer linha residual. A remoção física dessas tabelas depende de aprovação explícita futura.
4. **Calendário, Episódios de Hoje e Banner Automático:** Preservados intactos conforme escopo (`src/lib/taizen-calendar.server.ts`, `src/lib/season-banner.ts`).
5. **Variáveis de ambiente:** `.env.example` atualizado apenas com os nomes das variáveis dos 4 bancos split (sem segredos).
