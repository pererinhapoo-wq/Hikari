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

## 2. Como o backup é criado

1. Colocar operações de escrita administrativa em janela de manutenção somente leitura para evitar divergência entre os 4 bancos durante o snapshot.
2. Exportar o dump lógico completo (ou registrar snapshot PITR nativo do Turso) de cada banco separadamente, com carimbo de data/hora ISO único do lote:
   - `turso db shell hikari-catalog .dump > backup-<lote>-hikari-catalog.sql`
   - `turso db shell hikari-entities .dump > backup-<lote>-hikari-entities.sql`
   - `turso db shell hikari-episodes .dump > backup-<lote>-hikari-episodes.sql`
   - `turso db shell hikari-public-read .dump > backup-<lote>-hikari-public-read.sql`
3. Capturar também o snapshot de reprodução (`episode_sources` e `catalog_episode` com `videoUrl..videoUrl5`, `audio`, `opening_start_seconds`, `opening_end_seconds`, badges e `hikari_player_episode_id` se existir).
4. Calcular o hash SHA-256 (64 caracteres hexadecimais) e as contagens de linhas por tabela de cada banco, gravando tudo no manifesto JSON.

## 3. Como a integridade do backup é validada

1. Confirmar existência e tamanho maior que zero dos 4 arquivos de backup.
2. Recalcular o SHA-256 de cada arquivo e comparar com `entry.checksum` no manifesto.
3. Restaurar os 4 dumps em instâncias SQLite/libSQL temporárias isoladas e validar:
   - Presença de `_turso_migrations` e de todas as tabelas obrigatórias;
   - Presença de índices, triggers e tabela virtual `catalog_anime_fts` (em `hikari-catalog`);
   - Contagem de linhas por tabela idêntica a `entry.rowCounts`.
4. Exportar um relatório de evidência por banco (`restoreEvidenceLocation`) contendo identificador único (`restoreValidationId`), data (`restoreVerifiedAt`), resultado da restauração isolada, tabelas/índices/triggers encontrados e contagens conferidas. Calcular também `restoreEvidenceChecksum` (SHA-256) desse relatório. Somente após essas verificações concluir sem divergência marcar `integrityVerified: true`. O CLI recalcula os hashes do dump e da evidência antes de abrir conexões com Turso.

## 4. Como restaurar cada banco

- **`hikari-catalog`:** restaurar dump/snapshot verificado em `hikari-catalog` e conferir `_turso_migrations`, `catalog_anime`, `anime_alias`, `catalog_anime_id_alias`, `catalog_anime_fts` e triggers.
- **`hikari-entities`:** restaurar dump/snapshot verificado em `hikari-entities` e conferir `_turso_migrations`, `catalog_character`, `catalog_person`, `catalog_studio`, `catalog_company`, `anime_character`, `character_voice_actor`, `anime_studio`, `anime_company` e `anime_staff`.
- **`hikari-episodes`:** restaurar dump/snapshot verificado em `hikari-episodes` e conferir `_turso_migrations`, `catalog_season`, `catalog_episode` e integridade completa de `episode_sources`.
- **`hikari-public-read`:** restaurar dump/snapshot verificado em `hikari-public-read`, ou reconstruir somente depois que os 3 bancos primários estiverem integralmente consistentes e validados.

## 4.1. Gate obrigatório do importador Kitsu

O comando `scripts/import-kitsu-four-db.ts --execute --confirm` exige também `--backup-manifest=<caminho>` antes de abrir conexões com os bancos. O CLI resolve `entries[].location` e `entries[].restoreEvidenceLocation` relativos ao diretório do manifesto (ou usa caminhos absolutos), exige os oito arquivos regulares e não vazios, valida a estrutura completa do manifesto e recalcula em streaming os SHA-256 dos quatro dumps e das quatro evidências de restauração. Qualquer arquivo ausente, vazio ou com digest divergente interrompe o processo antes da conexão com Turso.

Depois da validação do manifesto, o importador exige `client.transaction` funcional nos quatro clientes: abre uma transação de verificação e executa rollback antes de começar. Não existe fallback de escrita direta. Cada lote SQL dos três bancos primários é executado em uma transação local; em falha, o lote corrente sofre rollback e a importação para sem reconstruir Public Read. Como lotes anteriores podem já ter sido confirmados, isso **não** é atomicidade da importação completa nem atomicidade distribuída: em caso de falha parcial, siga a seção 6 e restaure os bancos primários já confirmados a partir do manifesto validado.

A reconciliação de `hikari-public-read` usa uma única transação de escrita que engloba a reconstrução e a verificação de consistência. O commit só ocorre se a verificação terminar sem divergências; caso contrário, o rollback mantém a projeção anterior.

Exemplo de chamada (somente depois de gerar e validar os quatro dumps):

```sh
npx tsx scripts/import-kitsu-four-db.ts --execute --confirm --backup-manifest=./backups/manifest.json
```

## 5. Como evitar inconsistência entre os quatro bancos

- Executar sempre em modo **reconciliação segura não destrutiva**: nenhum registro exclusivo do Hikari é apagado automaticamente.
- Validar presença, schema e suporte real a `client.transaction` nos **quatro** bancos antes de abrir qualquer transação.
- Processar bancos primários primeiro (`hikari-catalog` → `hikari-entities` → `hikari-episodes`) e manter **`hikari-public-read` sempre por último**.
- Bloquear execução se houver conflito de identificadores, correspondência ambígua, paginação Kitsu incompleta ou manifesto de backup inválido.

## 6. Procedimento quando um banco é confirmado e outro falha

1. O banco que falhou executa `tx.rollback()` imediatamente e a sequência é interrompida (`haltedOnError = true`).
2. Nenhum banco subsequente (incluindo `hikari-public-read`) é iniciado.
3. Registrar exatamente quais bancos ficaram em `committed`, `rolled_back`/`failed` e `not_started` a partir de `report.dbReports`.
4. Restaurar **todos** os bancos marcados como `committed` a partir do manifesto de backup verificado do mesmo lote para devolver os quatro bancos ao estado consistente anterior.
5. Reexecutar `validateFourDbConsistency()` em modo somente leitura antes de reabrir escritas.

## 7. Como impedir que `hikari-public-read` exponha migração parcial

- `hikari-public-read` nunca é atualizado nem reconstruído quando existe qualquer falha em banco primário, conflito, ambiguidade, paginação truncada, falha de busca Kitsu ou pendência de reassociação de reprodução.
- Durante a execução, `hikari-public-read` continua servindo o último estado íntegro confirmado.
- A promoção de `hikari-public-read` só acontece após commit confirmado dos bancos primários e validação completa pós-reconciliação.
