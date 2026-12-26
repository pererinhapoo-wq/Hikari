# Plano de Backup e Recuperação — Quatro Bancos Turso (Hikari)

> **Importante:** Os quatro bancos Turso (`hikari-catalog`, `hikari-entities`, `hikari-episodes`, `hikari-public-read`) são bancos libSQL independentes. **Não existe atomicidade distribuída ACID entre eles.** Quatro transações individuais garantem atomicidade apenas dentro de cada banco.

Este documento descreve o procedimento obrigatório antes de qualquer execução real (`--execute`) de reconciliação ou importação Kitsu.

## 1. Bancos incluídos no manifesto obrigatório

Todo lote de execução exige backup verificado dos **quatro** bancos no mesmo ponto no tempo:

1. `hikari-catalog`
2. `hikari-entities`
3. `hikari-episodes`
4. `hikari-public-read`

O manifesto (`FourDbBackupManifest`) é validado programaticamente por `validateFourDbBackupManifest()` antes de qualquer escrita em `replaceFourDbContent()`. Ausência ou falha de validação bloqueia `EXECUTE` com `BackupRequiredError`.

## 2. Como o backup é criado (automatizado e verificável)

1. Colocar operações de escrita administrativa em janela de manutenção somente leitura para evitar divergência entre os 4 bancos durante o snapshot.
2. Executar o script automatizado de backup + restauração isolada (somente leitura nos bancos de origem):

```sh
# Dry-run (não conecta nem grava arquivos)
npx tsx --tsconfig tsconfig.kitsu-test.json scripts/backup-kitsu-four-db.ts --dry-run

# Execução real (exige as 8 variáveis de ambiente dos 4 bancos Turso)
npx tsx --tsconfig tsconfig.kitsu-test.json scripts/backup-kitsu-four-db.ts --execute --output-dir=./backups/kitsu-lote-001
```

O script `scripts/backup-kitsu-four-db.ts` (via `createAndVerifyFourDbBackups()` em `src/lib/kitsu-import/backup-restore.server.ts`):
- Exporta dump lógico SQL completo de cada um dos 4 bancos usando um proxy **somente leitura** (bloqueia qualquer escrita na origem).
- Preserva `CREATE TABLE` / `CREATE VIRTUAL TABLE`, dados de todas as tabelas (incluindo `_turso_migrations` e `episode_sources`), índices e triggers; ignora tabelas-sombra internas do FTS5 e reconstrói `catalog_anime_fts` antes de recriar triggers.
- Codifica valores `BLOB` e `TEXT` com byte nulo (`\0`) em hex seguro para evitar corrupção.
- Calcula SHA-256 real em streaming de cada dump (`.sql`).
- Restaura cada dump em um arquivo SQLite/libSQL temporário **isolado** (`mkdtempSync`, removido em `finally`).
- Valida `PRAGMA integrity_check === "ok"`, presença de `_turso_migrations`, tabelas obrigatórias, índices e triggers esperados, `integrity-check` do FTS5 (`catalog_anime_fts` === `catalog_anime` em `hikari-catalog`) e igualdade exata de contagens (`sourceRowCounts === restoredRowCounts`).
- Gera os 4 arquivos de evidência `*.restore.json` com seus próprios SHA-256 e `backup-report.json`.
- **Somente** grava `manifest.json` se os **quatro** dumps e as **quatro** restaurações isoladas passarem sem erros.

Para validar um manifesto já existente sem conectar ao Turso:

```sh
npx tsx --tsconfig tsconfig.kitsu-test.json scripts/backup-kitsu-four-db.ts --verify-only=./backups/kitsu-lote-001/manifest.json
```

## 3. Como a integridade do backup é validada

`verifyManifestAndRestoreEvidenceFiles()` (chamado antes de qualquer conexão Turso nos CLIs de limpeza e importação) verifica:

1. Estrutura completa do manifesto (`FourDbBackupManifest`) cobrindo os 4 bancos obrigatórios.
2. Existência e tamanho maior que zero dos **8 arquivos** (4 dumps `.sql` + 4 evidências `.restore.json`).
3. Recálculo real em streaming do SHA-256 de cada dump e comparação com `entry.checksum`.
4. Recálculo real em streaming do SHA-256 de cada evidência e comparação com `entry.restoreEvidenceChecksum`.
5. **Vinculação real do conteúdo da evidência** (rejeita evidência inventada ou reutilizada de outro lote):
   - `version === 1`, `db === entry.db`
   - `dumpChecksum === actualDumpSha256`
   - `restoreValidationId` e `restoreVerifiedAt` idênticos ao manifesto
   - `integrityVerified === true`, `migrationsPresent === true`, `sqliteIntegrityCheck === "ok"`, `rowCountsMatch === true`
   - `missingTables`, `missingIndexes`, `missingTriggers` e `errors` vazios
   - Igualdade exata entre `entry.rowCounts`, `evidence.sourceRowCounts` e `evidence.restoredRowCounts`
   - `fts5Integrity.ok === true` e `fts5Integrity.ftsRowCount === fts5Integrity.animeRowCount` em `hikari-catalog`

Qualquer divergência bloqueia imediatamente o `--execute` antes da abertura de conexões com Turso.

## 4. Fluxo controlado em duas etapas (substituição integral autorizada)

O usuário autorizou a **substituição integral do conteúdo** dos 4 bancos preservando todas as estruturas (`schemas`, tabelas, índices, triggers, `catalog_anime_fts` e `_turso_migrations`).

### Etapa 1 — Limpeza integral somente de conteúdo (`replace-turso-content.ts`)

Modo padrão: `--mode=full-replace` (`strategy: "full_content_replacement"`).
- Apaga **todos os registros de conteúdo** dos 4 bancos em ordem segura filho → pai, incluindo `episode_sources` e tabelas legadas de entidade em `hikari-catalog` (sem `DROP`/`ALTER`/`TRUNCATE`).
- Preserva `_turso_migrations`, `turso_sync_state` (a menos que `--clear-sync-state` seja passado explicitamente), todas as tabelas, índices, triggers e `catalog_anime_fts` (vazia e com `integrity-check` validado).
- Exige todos os 4 bancos (`--only` é bloqueado em `--mode=full-replace --execute`), `--confirm`, `--target-confirm=FOUR_DBS` e `--backup-manifest` verificado.
- O modo legado `--mode=safe-reconcile` permanece disponível apenas para uso programático não destrutivo (`preservePlaybackSources = true` por padrão).

```sh
# 1. Dry-run da limpeza (somente leitura)
npx tsx --tsconfig tsconfig.kitsu-test.json scripts/replace-turso-content.ts --dry-run --mode=full-replace

# 2. Execução real (APENAS após backup verificado e aprovação explícita)
npx tsx --tsconfig tsconfig.kitsu-test.json scripts/replace-turso-content.ts \
  --execute --confirm --target-confirm=FOUR_DBS \
  --mode=full-replace \
  --backup-manifest=./backups/kitsu-lote-001/manifest.json
```

### Etapa 2 — Importação completa do Kitsu (`import-kitsu-four-db.ts`)

- Em `--execute`, **opções parciais são proibidas** (`--skip-entities`, `--skip-episodes`, `--max-pages`, `--anime-ids`) e retomada de checkpoint com `partial: true` é bloqueada (`PartialImportBlockedError`).
- Segue `links.next` sem limite silencioso de 500 páginas (com teto de segurança de 5.000 páginas e detecção de ciclos em `visitedPageUrls`).
- Usa retries, checkpoints incrementais e retomada via `--resume`.
- Requer `client.transaction` real nos 4 bancos (abre e executa rollback de probe antes de iniciar).
- Importa os 3 bancos primários (`hikari-catalog` → `hikari-entities` → `hikari-episodes`) e reconstrói `hikari-public-read` **somente depois** de todos os primários concluírem e passarem sem erros.
- Pós-importação, executa `validateFourDbConsistency()` verificando contagens reais, órfãos (aliases, IDs, personagens, dubladores, estúdios, empresas, staff, episódios/temporadas), FTS5 (órfãos, duplicatas e `integrity-check`) e integridade estrutural (`tabelas`/`índices`/`triggers`/`_turso_migrations`).

```sh
# 1. Dry-run completo (somente leitura; sem --max-pages/--anime-ids/--skip-*)
npx tsx --tsconfig tsconfig.kitsu-test.json scripts/import-kitsu-four-db.ts --dry-run

# 2. Execução real (APENAS após backup verificado, Etapa 1 concluída e aprovação explícita)
npx tsx --tsconfig tsconfig.kitsu-test.json scripts/import-kitsu-four-db.ts \
  --execute --confirm \
  --backup-manifest=./backups/kitsu-lote-001/manifest.json \
  --checkpoint=.kitsu-import-checkpoint.json \
  --report=kitsu-import-report.json \
  --rebuild-public-read
```

## 5. Como restaurar cada banco

- **`hikari-catalog`:** restaurar dump/snapshot verificado e conferir `_turso_migrations`, `catalog_anime`, `anime_alias`, `catalog_anime_id_alias`, `catalog_anime_fts` (e `integrity-check`) e triggers.
- **`hikari-entities`:** restaurar dump/snapshot verificado e conferir `_turso_migrations`, `catalog_character`, `catalog_person`, `catalog_studio`, `catalog_company`, `anime_character`, `character_voice_actor`, `anime_studio`, `anime_company` e `anime_staff`.
- **`hikari-episodes`:** restaurar dump/snapshot verificado e conferir `_turso_migrations`, `catalog_season`, `catalog_episode` e integridade completa de `episode_sources`.
- **`hikari-public-read`:** restaurar dump/snapshot verificado, ou reconstruir somente depois que os 3 bancos primários estiverem integralmente consistentes e validados.

## 6. Procedimento de recuperação quando há commit parcial entre bancos

Como não há atomicidade distribuída entre os 4 bancos Turso:

1. **Na limpeza (`replace-turso-content.ts`):** se um banco falhar, a transação daquele banco sofre `rollback()` imediato, `haltedOnError = true` e os bancos seguintes (incluindo `hikari-public-read`) permanecem `not_started`.
2. **Na importação (`import-kitsu-four-db.ts`):** se um banco primário confirma um anime e outro banco primário falha, `report.partialCommitState` registra o `animeId`, quais bancos foram confirmados e qual falhou, e o fluxo interrompe **antes** de reconstruir `hikari-public-read`.
3. **Recuperação obrigatória:**
   - Identificar os bancos marcados como `committed` no relatório (`report.dbReports` ou `report.partialCommitState`).
   - Restaurar **todos** os bancos em estado parcial/alterado a partir do `manifest.json` verificado do mesmo lote.
   - Reexecutar `validateFourDbConsistency()` em modo somente leitura antes de reabrir escritas ou retomar uma nova carga completa.

## 7. Como impedir que `hikari-public-read` exponha estado parcial

- `hikari-public-read` nunca é reconstruído quando existe qualquer falha em banco primário, conflito, ambiguidade, paginação truncada, ciclo de paginação, execução parcial (`isPartial: true`) ou `partialCommitState` ativo.
- A reconstrução de `hikari-public-read` roda em transação única que inclui verificação de consistência; qualquer divergência aciona `rollback()`.
- Durante incidentes ou importação em andamento, `hikari-public-read` mantém o último estado íntegro confirmado até a promoção final.

## 8. Limitações de cobertura do Kitsu (não recuperáveis pela importação)

A importação do Kitsu **não** recupera nem deve declarar que recupera:
- URLs de streaming / reprodução próprias do Hikari (`videoUrl`..`videoUrl5`, `episode_sources`);
- Áudio / dublagem PT-BR própria do Hikari (`audio`);
- Tempos de abertura (`opening_start_seconds`, `opening_end_seconds`);
- Selos / badges internos (`badge_*`);
- `country_of_origin`, `logoUrl`/`website` de empresas/estúdios, `establishedYear`/`description` de estúdios, `nativeName` de pessoas e ranking `trending` persistente.

Esses dados dependem exclusivamente de fontes próprias do Hikari (ou restauração a partir do backup gerado na seção 2 caso precise recuperá-los após uma limpeza integral).
