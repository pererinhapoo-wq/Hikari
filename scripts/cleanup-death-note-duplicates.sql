-- ============================================================================
-- NEON CORE 1 — Inspeção, limpeza segura e validação de duplicados: Death Note
-- ============================================================================
-- Escopo ESTRITO:
--   - Executar SOMENTE no PostgreSQL principal (NEON CORE 1 / HIKARI_ADMIN_DATABASE_URL).
--   - NÃO executar em CORE 2, COMMENTS, PROFILE ou SOCIAL.
--   - NÃO altera Turso nem Upstash.
--   - Afeta SOMENTE registros de Death Note (anilistId = 1535, malId = 1535,
--     kitsuId = 1376 ou título normalizado 'death note'). Outros animes NÃO são tocados.
--
-- Nota sobre "29 registros pendentes":
--   Não existe tabela de fila/outbox de animes no PostgreSQL em migrations/.
--   A fila de pendências exibida no Admin fica no localStorage do navegador
--   sob a chave 'hikari-episode-outbox-v1'.
--   Se os 29 registros estiverem em catalog_anime (ou em catalog_episode),
--   as consultas abaixo identificam e limpam com segurança.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1) INSPEÇÃO SOMENTE LEITURA (execute primeiro)
-- ----------------------------------------------------------------------------
WITH dn_candidates AS (
  SELECT
    a."id",
    a."title",
    a."titleRomaji",
    a."titleEnglish",
    a."anilistId",
    a."malId",
    a."kitsuId",
    a."format",
    a."year",
    a."hidden",
    a."archived_at",
    a."duplicate_of_id",
    a."createdAt",
    a."updatedAt",
    (SELECT COUNT(*) FROM "catalog_episode" e WHERE e."animeId" = a."id") AS episode_count,
    (SELECT COUNT(*) FROM "catalog_season" s WHERE s."animeId" = a."id") AS season_count,
    (
      lower(coalesce(a."title", '')) LIKE '%dubl%'
      OR lower(coalesce(a."titleRomaji", '')) LIKE '%dubl%'
      OR lower(coalesce(a."titleEnglish", '')) LIKE '%dubl%'
      OR a."duplicate_of_id" IS NOT NULL
    ) AS is_dubbed_variant
  FROM "catalog_anime" a
  WHERE
    a."anilistId" = 1535
    OR a."malId" = 1535
    OR a."kitsuId" = 1376
    OR lower(btrim(coalesce(a."title_norm", ''))) = 'death note'
    OR lower(btrim(coalesce(a."title", ''))) = 'death note'
    OR lower(btrim(coalesce(a."titleRomaji", ''))) = 'death note'
    OR lower(btrim(coalesce(a."titleEnglish", ''))) = 'death note'
)
SELECT *
FROM dn_candidates
ORDER BY
  is_dubbed_variant ASC,
  (archived_at IS NOT NULL) ASC,
  (("anilistId" = 1535)::int + ("malId" = 1535)::int + ("kitsuId" = 1376)::int) DESC,
  episode_count DESC,
  "createdAt" ASC;

-- Verificar possíveis episódios duplicados no mesmo slot (animeId, seasonNumber, number)
SELECT "animeId", "seasonNumber", "number", COUNT(*) AS total
FROM "catalog_episode"
WHERE "animeId" IN (
  SELECT "id"
  FROM "catalog_anime"
  WHERE "anilistId" = 1535
     OR "malId" = 1535
     OR "kitsuId" = 1376
     OR lower(btrim(coalesce("title_norm", ''))) = 'death note'
     OR lower(btrim(coalesce("title", ''))) = 'death note'
)
GROUP BY "animeId", "seasonNumber", "number"
HAVING COUNT(*) > 1;

-- Verificar aliases já registrados para Death Note
SELECT *
FROM "catalog_anime_id_alias"
WHERE "anilist_id" = 1535
   OR "mal_id" = 1535
   OR "kitsu_id" = 1376
   OR lower(btrim(coalesce("title_norm", ''))) = 'death note'
ORDER BY "updated_at" DESC;

-- ----------------------------------------------------------------------------
-- 2) LIMPEZA TRANSACIONAL SEGURA (DRY-RUN POR PADRÃO: termina com ROLLBACK)
--    Revise a saída do dry-run antes de trocar ROLLBACK por COMMIT.
--    Preserva o registro canônico legendado (e qualquer variante dublada legítima),
--    realoca temporadas/episódios legítimos dos duplicados e cria alias antes de
--    arquivar/remover apenas as linhas duplicadas de Death Note.
-- ----------------------------------------------------------------------------
BEGIN;

CREATE TEMP TABLE _dn_scope ON COMMIT DROP AS
SELECT
  a."id",
  a."anilistId",
  a."malId",
  a."kitsuId",
  a."archived_at",
  a."createdAt",
  (SELECT COUNT(*) FROM "catalog_episode" e WHERE e."animeId" = a."id") AS episode_count,
  (
    lower(coalesce(a."title", '')) LIKE '%dubl%'
    OR lower(coalesce(a."titleRomaji", '')) LIKE '%dubl%'
    OR lower(coalesce(a."titleEnglish", '')) LIKE '%dubl%'
    OR a."duplicate_of_id" IS NOT NULL
  ) AS is_dubbed_variant
FROM "catalog_anime" a
WHERE
  a."archived_at" IS NULL
  AND (
    a."anilistId" = 1535
    OR a."malId" = 1535
    OR a."kitsuId" = 1376
    OR lower(btrim(coalesce(a."title_norm", ''))) = 'death note'
    OR lower(btrim(coalesce(a."title", ''))) = 'death note'
    OR lower(btrim(coalesce(a."titleRomaji", ''))) = 'death note'
    OR lower(btrim(coalesce(a."titleEnglish", ''))) = 'death note'
  );

-- Seleciona EXATAMENTE 1 registro canônico (não dublado)
CREATE TEMP TABLE _dn_canonical ON COMMIT DROP AS
SELECT "id"
FROM _dn_scope
WHERE is_dubbed_variant = FALSE
ORDER BY
  (("anilistId" = 1535)::int + ("malId" = 1535)::int + ("kitsuId" = 1376)::int) DESC,
  episode_count DESC,
  (CASE WHEN "id" = '1535' THEN 0 WHEN "id" LIKE 'local-%' THEN 2 ELSE 1 END) ASC,
  "createdAt" ASC,
  "id" ASC
LIMIT 1;

-- Lista APENAS duplicados não dublados que NÃO são o registro canônico
CREATE TEMP TABLE _dn_duplicates ON COMMIT DROP AS
SELECT s."id"
FROM _dn_scope s
CROSS JOIN _dn_canonical c
WHERE s.is_dubbed_variant = FALSE
  AND s."id" <> c."id";

-- Pré-visualizar o que será preservado e o que será consolidado
SELECT 'CANONICAL' AS role, "id" FROM _dn_canonical
UNION ALL
SELECT 'DUPLICATE' AS role, "id" FROM _dn_duplicates;

-- 2.1) Garantir temporadas legítimas no registro canônico antes de mover episódios
INSERT INTO "catalog_season" ("animeId", "number", "title", "position", "createdAt")
SELECT c."id", s."number", s."title", s."position", s."createdAt"
FROM "catalog_season" s
JOIN _dn_duplicates d ON d."id" = s."animeId"
CROSS JOIN _dn_canonical c
ON CONFLICT ("animeId", "number") DO NOTHING;

-- 2.2) Mover apenas episódios que NÃO conflitam com slots já existentes no canônico
UPDATE "catalog_episode" e
SET "animeId" = c."id", "updatedAt" = CURRENT_TIMESTAMP
FROM _dn_duplicates d
CROSS JOIN _dn_canonical c
WHERE e."animeId" = d."id"
  AND NOT EXISTS (
    SELECT 1
    FROM "catalog_episode" existing
    WHERE existing."animeId" = c."id"
      AND existing."seasonNumber" = e."seasonNumber"
      AND existing."number" = e."number"
  );

-- 2.3) Registrar aliases para preservar links antigos e impedir recriação
INSERT INTO "catalog_anime_id_alias" ("old_id", "current_id", "anilist_id", "mal_id", "kitsu_id", "updated_at")
SELECT d."id", c."id", 1535, 1535, 1376, CURRENT_TIMESTAMP
FROM _dn_duplicates d
CROSS JOIN _dn_canonical c
ON CONFLICT ("old_id") DO UPDATE
SET "current_id" = EXCLUDED."current_id",
    "updated_at" = CURRENT_TIMESTAMP;

-- 2.4) Liberar IDs externos das linhas duplicadas e removê-las somente se não restarem episódios exclusivos
UPDATE "catalog_anime"
SET "anilistId" = NULL,
    "malId" = NULL,
    "kitsuId" = NULL,
    "archived_at" = CURRENT_TIMESTAMP,
    "hidden" = TRUE,
    "updatedAt" = CURRENT_TIMESTAMP
WHERE "id" IN (SELECT "id" FROM _dn_duplicates);

-- 2.5) Restaurar cada ID externo no registro canônico (individualmente, se livre)
UPDATE "catalog_anime" a
SET "anilistId" = CASE
      WHEN a."anilistId" IS NULL AND NOT EXISTS (
        SELECT 1 FROM "catalog_anime" other WHERE other."id" <> c."id" AND other."anilistId" = 1535
      ) THEN 1535
      ELSE a."anilistId"
    END,
    "malId" = CASE
      WHEN a."malId" IS NULL AND NOT EXISTS (
        SELECT 1 FROM "catalog_anime" other WHERE other."id" <> c."id" AND other."malId" = 1535
      ) THEN 1535
      ELSE a."malId"
    END,
    "kitsuId" = CASE
      WHEN a."kitsuId" IS NULL AND NOT EXISTS (
        SELECT 1 FROM "catalog_anime" other WHERE other."id" <> c."id" AND other."kitsuId" = 1376
      ) THEN 1376
      ELSE a."kitsuId"
    END,
    "updatedAt" = CURRENT_TIMESTAMP
FROM _dn_canonical c
WHERE a."id" = c."id";

-- 2.6) Apagar somente duplicados vazios (zero episódios restantes) já migrados e aliasados
DELETE FROM "catalog_anime" a
USING _dn_duplicates d
WHERE a."id" = d."id"
  AND NOT EXISTS (
    SELECT 1 FROM "catalog_episode" e WHERE e."animeId" = a."id"
  );

-- Verificação dentro da própria transação antes de confirmar:
SELECT COUNT(*) AS remaining_active_non_dubbed_death_note
FROM "catalog_anime" a
WHERE a."archived_at" IS NULL
  AND (
    a."anilistId" = 1535
    OR a."malId" = 1535
    OR a."kitsuId" = 1376
    OR lower(btrim(coalesce(a."title_norm", ''))) = 'death note'
    OR lower(btrim(coalesce(a."title", ''))) = 'death note'
  )
  AND NOT (
    lower(coalesce(a."title", '')) LIKE '%dubl%'
    OR lower(coalesce(a."titleRomaji", '')) LIKE '%dubl%'
    OR lower(coalesce(a."titleEnglish", '')) LIKE '%dubl%'
    OR a."duplicate_of_id" IS NOT NULL
  );

-- TROQUE PARA COMMIT; SOMENTE APÓS VALIDAR OS RESULTADOS ACIMA:
ROLLBACK;

-- ----------------------------------------------------------------------------
-- 3) VALIDAÇÃO PÓS-LIMPEZA (execute após COMMIT)
-- ----------------------------------------------------------------------------
SELECT "id", "title", "anilistId", "malId", "kitsuId", "hidden", "archived_at",
       (SELECT COUNT(*) FROM "catalog_episode" e WHERE e."animeId" = a."id") AS episode_count
FROM "catalog_anime" a
WHERE a."archived_at" IS NULL
  AND (
    a."anilistId" = 1535
    OR a."malId" = 1535
    OR a."kitsuId" = 1376
    OR lower(btrim(coalesce(a."title_norm", ''))) = 'death note'
    OR lower(btrim(coalesce(a."title", ''))) = 'death note'
  )
ORDER BY "id";
