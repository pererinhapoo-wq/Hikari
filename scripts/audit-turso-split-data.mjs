#!/usr/bin/env node

import pg from "pg";
import { createHash } from "node:crypto";
import { createClient as createLibsqlClient } from "@libsql/client/web";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

const VIDEO_FIELDS = [
  ["player1", "videoUrl"],
  ["player2", "videoUrl2"],
  ["player3", "videoUrl3"],
  ["player4", "videoUrl4"],
  ["player5", "videoUrl5"],
];

const PLAYER_ID_SCHEME_OR_PREFIX = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;
const PLAYER_ID_LIKELY_DOMAIN =
  /(?:hikari-player|hikariplayer|\.(?:vercel\.app|cc\.cd|com|net|org|io|dev|app|tv|br|me|co|xyz)(?:$|[:/?#]))/i;
const SAFE_DATA_IMAGE_THUMB =
  /^data:image\/(?:png|jpeg|jpg|webp|gif|avif);base64,[a-z0-9+/=]+$/i;

export function assertReadOnlyQuery(sql) {
  if (
    typeof sql !== "string" ||
    !/^\s*SELECT\b/i.test(sql) ||
    /\b(?:INSERT|UPDATE|DELETE|TRUNCATE|CREATE|ALTER|DROP|GRANT|REVOKE|CALL|COPY|VACUUM|ANALYZE|PRAGMA|ATTACH|DETACH|REPLACE)\b/i.test(sql) ||
    /;\s*\S/.test(sql)
  ) {
    throw new Error("Blocked non-read-only or multi-statement SQL.");
  }
  return sql;
}

function isHttpUrl(value) {
  if (typeof value !== "string" || !value.trim()) return false;
  try {
    const parsed = new URL(value.trim());
    return (parsed.protocol === "https:" || parsed.protocol === "http:") && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

function isValidPlayerId(value) {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 128) return false;
  if (
    PLAYER_ID_SCHEME_OR_PREFIX.test(trimmed) ||
    trimmed.includes("://") ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("?") ||
    trimmed.includes("#") ||
    trimmed.includes(":") ||
    trimmed.includes("@") ||
    PLAYER_ID_LIKELY_DOMAIN.test(trimmed) ||
    /\s/.test(trimmed) ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("..")
  ) {
    return false;
  }
  return true;
}

function isValidThumbnail(value) {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed === "#") return false;
  const lower = trimmed.toLowerCase();

  if (
    lower.startsWith("javascript:") ||
    lower.startsWith("vbscript:") ||
    lower.startsWith("blob:")
  ) return false;

  if (lower.startsWith("data:")) {
    return trimmed.length <= 4096 && SAFE_DATA_IMAGE_THUMB.test(trimmed);
  }

  if (trimmed.startsWith("//")) {
    try {
      return new URL("https:" + trimmed).protocol === "https:";
    } catch {
      return false;
    }
  }

  if (trimmed.startsWith("/")) return true;
  return isHttpUrl(trimmed);
}

function clean(value) {
  return typeof value === "string" ? value.trim() : "";
}

export function compareIdSets(leftIds, rightIds) {
  const left = new Set(leftIds.map((id) => String(id)));
  const right = new Set(rightIds.map((id) => String(id)));
  let matched = 0;
  for (const id of left) if (right.has(id)) matched += 1;
  return {
    leftCount: left.size,
    rightCount: right.size,
    matched,
    leftOnly: left.size - matched,
    rightOnly: right.size - matched,
  };
}

export function summarizeVideoSlots(rows) {
  const summary = { episodes: rows.length, slots: {} };
  for (const [label, field] of VIDEO_FIELDS) {
    let filled = 0;
    let empty = 0;
    let invalidFormat = 0;
    for (const row of rows) {
      const value = clean(row[field]);
      if (!value) {
        empty += 1;
      } else {
        filled += 1;
        if (!isHttpUrl(value)) invalidFormat += 1;
      }
    }
    summary.slots[label] = { field, filled, empty, invalidFormat };
  }
  return summary;
}

export function compareVideoSlotsByEpisodeId(adminRows, legacyRows) {
  const adminById = new Map(adminRows.map((row) => [String(row.id), row]));
  const legacyById = new Map(legacyRows.map((row) => [String(row.id), row]));
  const ids = new Set([...adminById.keys(), ...legacyById.keys()]);
  const result = {
    adminEpisodes: adminById.size,
    legacyTursoEpisodes: legacyById.size,
    matchedEpisodeIds: [...adminById.keys()].filter((id) => legacyById.has(id)).length,
    adminOnlyEpisodeIds: [...adminById.keys()].filter((id) => !legacyById.has(id)).length,
    legacyOnlyEpisodeIds: [...legacyById.keys()].filter((id) => !adminById.has(id)).length,
    slots: {},
  };

  for (const [label, field] of VIDEO_FIELDS) {
    let adminFilled = 0;
    let legacyFilled = 0;
    let legacyOnlyFilled = 0;
    let adminOnlyFilled = 0;
    let valueMismatches = 0;
    for (const id of ids) {
      const adminValue = clean(adminById.get(id)?.[field]);
      const legacyValue = clean(legacyById.get(id)?.[field]);
      if (adminValue) adminFilled += 1;
      if (legacyValue) legacyFilled += 1;
      if (legacyValue && !adminValue) legacyOnlyFilled += 1;
      if (adminValue && !legacyValue) adminOnlyFilled += 1;
      if (adminValue && legacyValue) {
        const adminHash = createHash("sha256").update(adminValue).digest("hex");
        const legacyHash = createHash("sha256").update(legacyValue).digest("hex");
        if (adminHash !== legacyHash) valueMismatches += 1;
      }
    }
    result.slots[label] = {
      field,
      adminFilled,
      legacyTursoFilled: legacyFilled,
      legacyOnlyFilled,
      adminOnlyFilled,
      valueMismatches,
    };
  }
  return result;
}

export function summarizeEpisodeMetadata(rows, adminRows, episodeAnimeIds) {
  const adminById = new Map(adminRows.map((row) => [String(row.id), row]));
  const animeIds = new Set(episodeAnimeIds.map((id) => String(id)));
  const playerIdCounts = new Map();

  let playerIdFilled = 0;
  let playerIdEmpty = 0;
  let playerIdInvalid = 0;
  let thumbnailFilled = 0;
  let thumbnailEmpty = 0;
  let thumbnailInvalid = 0;
  let inPublishedAdmin = 0;
  let inUnpublishedAdmin = 0;
  let notInAdmin = 0;
  let orphanAnimeReferences = 0;

  for (const row of rows) {
    const playerId = clean(row.hikari_player_episode_id);
    if (!playerId) {
      playerIdEmpty += 1;
    } else {
      playerIdFilled += 1;
      playerIdCounts.set(playerId, (playerIdCounts.get(playerId) ?? 0) + 1);
      if (!isValidPlayerId(playerId)) playerIdInvalid += 1;
    }

    const thumbnail = clean(row.thumbnail);
    if (!thumbnail) {
      thumbnailEmpty += 1;
    } else {
      thumbnailFilled += 1;
      if (!isValidThumbnail(thumbnail)) thumbnailInvalid += 1;
    }

    const adminEpisode = adminById.get(String(row.id));
    if (!adminEpisode) {
      notInAdmin += 1;
    } else if (adminEpisode.published === true) {
      inPublishedAdmin += 1;
    } else {
      inUnpublishedAdmin += 1;
    }

    if (!animeIds.has(String(row.animeId))) orphanAnimeReferences += 1;
  }

  let duplicatePlayerIdRows = 0;
  for (const count of playerIdCounts.values()) {
    if (count > 1) duplicatePlayerIdRows += count - 1;
  }

  return {
    totalEpisodes: rows.length,
    playerId: {
      filled: playerIdFilled,
      empty: playerIdEmpty,
      invalid: playerIdInvalid,
      duplicateRows: duplicatePlayerIdRows,
    },
    thumbnail: {
      filled: thumbnailFilled,
      empty: thumbnailEmpty,
      invalid: thumbnailInvalid,
    },
    relationToAdmin: {
      matchingPublished: inPublishedAdmin,
      matchingUnpublished: inUnpublishedAdmin,
      notPresentInAdmin: notInAdmin,
    },
    missingAnimeParentRows: orphanAnimeReferences,
  };
}

export function summarizeAliasIntegrity({ aliases, animeIds, searchAliases }) {
  const catalogIds = new Set(animeIds.map((id) => String(id)));
  const aliasOldIds = new Set(aliases.map((row) => String(row.old_id)));
  let unresolvedTargets = 0;
  let selfReferences = 0;

  for (const row of aliases) {
    const oldId = clean(row.old_id);
    const currentId = clean(row.current_id);
    if (currentId && currentId === oldId) selfReferences += 1;
    if (
      currentId &&
      !catalogIds.has(currentId) &&
      !aliasOldIds.has(currentId)
    ) {
      unresolvedTargets += 1;
    }
  }

  let searchAliasOrphans = 0;
  let emptyNormalizedAliases = 0;
  for (const row of searchAliases) {
    if (!catalogIds.has(String(row.anime_id))) searchAliasOrphans += 1;
    if (!clean(row.alias_norm)) emptyNormalizedAliases += 1;
  }

  return {
    catalogAliases: aliases.length,
    unresolvedTargets,
    selfReferences,
    searchAliases: searchAliases.length,
    searchAliasOrphans,
    emptyNormalizedAliases,
  };
}

function aliasMappingKeys(rows) {
  return rows.map((row) => clean(row.old_id) + "=>" + clean(row.current_id));
}

function searchAliasKeys(rows) {
  return rows.map((row) => clean(row.anime_id) + "::" + clean(row.alias_norm));
}

export function compareMetadataCopy(authorityRows, copyRows) {
  const authority = new Map(authorityRows.map((row) => [String(row.id), row]));
  let missingAuthorityIds = 0;
  let playerIdMissingInCopy = 0;
  let thumbnailMissingInCopy = 0;
  let playerIdConflicts = 0;
  let thumbnailConflicts = 0;

  for (const copy of copyRows) {
    const source = authority.get(String(copy.id));
    if (!source) {
      missingAuthorityIds += 1;
      continue;
    }
    const sourcePlayerId = clean(source.hikari_player_episode_id);
    const copyPlayerId = clean(copy.hikari_player_episode_id);
    const sourceThumbnail = clean(source.thumbnail);
    const copyThumbnail = clean(copy.thumbnail);

    if (sourcePlayerId && !copyPlayerId) playerIdMissingInCopy += 1;
    if (sourceThumbnail && !copyThumbnail) thumbnailMissingInCopy += 1;
    if (sourcePlayerId && copyPlayerId && sourcePlayerId !== copyPlayerId) playerIdConflicts += 1;
    if (sourceThumbnail && copyThumbnail && sourceThumbnail !== copyThumbnail) thumbnailConflicts += 1;
  }

  return {
    copyRows: copyRows.length,
    copyIdsMissingInEpisodeStorage: missingAuthorityIds,
    playerIdsMissingInCopy: playerIdMissingInCopy,
    thumbnailsMissingInCopy: thumbnailMissingInCopy,
    playerIdConflicts,
    thumbnailConflicts,
  };
}

async function withPostgresReadOnly(envObj, envName, callback) {
  const connectionString = envObj[envName]?.trim();
  if (!connectionString) throw new Error("missing secret " + envName);

  const pool = new pg.Pool({
    connectionString,
    max: 1,
    connectionTimeoutMillis: 8000,
    idleTimeoutMillis: 5000,
    options: "-c default_transaction_read_only=on",
  });

  try {
    const identity = await pool.query(
      assertReadOnlyQuery("SELECT current_setting('transaction_read_only') AS read_only"),
    );
    if (identity.rows[0]?.read_only !== "on") {
      throw new Error("read-only session not confirmed");
    }
    const query = async (sql, params = []) => {
      const result = await pool.query(assertReadOnlyQuery(sql), params);
      return result.rows;
    };
    return await callback(query);
  } finally {
    await pool.end().catch(() => {});
  }
}

async function withTursoReadOnly(envObj, urlName, tokenName, callback) {
  const url = envObj[urlName]?.trim();
  const authToken = envObj[tokenName]?.trim();
  if (!url || !authToken) throw new Error("missing secrets " + urlName + " / " + tokenName);

  const client = createLibsqlClient({ url, authToken });
  try {
    await client.execute({ sql: assertReadOnlyQuery("SELECT 1 AS connected") });
    const query = async (sql, args = []) => {
      const result = await client.execute({ sql: assertReadOnlyQuery(sql), args });
      return result.rows.map((row) => ({ ...row }));
    };
    return await callback(query);
  } finally {
    await Promise.resolve(client.close()).catch(() => {});
  }
}

async function attempt(label, callback, failures) {
  try {
    return await callback();
  } catch {
    failures.push(label + ": conexão/consulta indisponível; detalhes omitidos.");
    return null;
  }
}

export async function runSplitDataAudit({
  envObj = process.env,
  logger = console,
} = {}) {
  const failures = [];

  const admin = await attempt("Neon Admin", () =>
    withPostgresReadOnly(envObj, "HIKARI_ADMIN_DATABASE_URL", async (query) => {
      const [episodes, animeIds, sources, aliases, searchAliases] = await Promise.all([
        query(
          'SELECT "id", "published", "videoUrl", "videoUrl2", "videoUrl3", "videoUrl4", "videoUrl5" FROM public."catalog_episode"',
        ),
        query('SELECT "id" FROM public."catalog_anime"'),
        query(
          'SELECT es."episode_id", ce."published", (ce."id" IS NULL) AS "orphan" FROM public."episode_sources" es LEFT JOIN public."catalog_episode" ce ON ce."id" = es."episode_id"',
        ),
        query('SELECT "old_id", "current_id" FROM public."catalog_anime_id_alias"'),
        query('SELECT "anime_id", "alias_norm" FROM public."anime_alias"'),
      ]);
      return { episodes, animeIds, sources, aliases, searchAliases };
    }),
    failures,
  );

  const episodesStorage = await attempt("Neon Episode Storage", () =>
    withPostgresReadOnly(envObj, "HIKARI_EPISODE_DATABASE_URL", async (query) => {
      const [episodes, animeIds] = await Promise.all([
        query(
          'SELECT "id", "animeId", "hikari_player_episode_id", "thumbnail" FROM public."catalog_episode"',
        ),
        query('SELECT "id" FROM public."catalog_anime"'),
      ]);
      return { episodes, animeIds };
    }),
    failures,
  );

  const core2 = await attempt("Neon CORE2", () =>
    withPostgresReadOnly(envObj, "DATABASE_URL_CORE_2", async (query) =>
      query(
        'SELECT "id", "hikari_player_episode_id", "thumbnail" FROM public."catalog_episode"',
      ),
    ),
    failures,
  );

  const legacyTurso = await attempt("Turso antigo hikari-catalog", () =>
    withTursoReadOnly(
      envObj,
      "TURSO_CATALOG_DATABASE_URL",
      "TURSO_CATALOG_AUTH_TOKEN",
      async (query) => {
        const [episodeRows, animeRows, aliases, searchAliases] = await Promise.all([
          query('SELECT "id", "videoUrl", "videoUrl2", "videoUrl3", "videoUrl4", "videoUrl5" FROM "catalog_episode"'),
          query('SELECT "id" FROM "catalog_anime"'),
          query('SELECT "old_id", "current_id" FROM "catalog_anime_id_alias"'),
          query('SELECT "anime_id", "alias_norm" FROM "anime_alias"'),
        ]);
        return {
          episodes: episodeRows,
          episodeIds: episodeRows.map((row) => String(row.id)),
          animeIds: animeRows.map((row) => String(row.id)),
          aliases,
          searchAliases,
        };
      },
    ),
    failures,
  );

  const report = {};

  if (admin) {
    const publishedIds = admin.episodes
      .filter((row) => row.published === true)
      .map((row) => String(row.id));
    const unpublishedIds = admin.episodes
      .filter((row) => row.published !== true)
      .map((row) => String(row.id));

    report.neonAdminVideoUrls = summarizeVideoSlots(admin.episodes);
    report.neonAdminEpisodeSources = {
      totalRows: admin.sources.length,
      attachedToPublishedEpisodes: admin.sources.filter((row) => row.orphan !== true && row.published === true).length,
      attachedToUnpublishedEpisodes: admin.sources.filter((row) => row.orphan !== true && row.published !== true).length,
      orphanRows: admin.sources.filter((row) => row.orphan === true).length,
    };
    report.neonAdminAliases = summarizeAliasIntegrity({
      aliases: admin.aliases,
      animeIds: admin.animeIds.map((row) => String(row.id)),
      searchAliases: admin.searchAliases,
    });

    if (legacyTurso) {
      report.publishedEpisodeIdsVsLegacyTurso = compareIdSets(
        publishedIds,
        legacyTurso.episodeIds,
      );
      report.legacyTursoVideoUrls = summarizeVideoSlots(legacyTurso.episodes);
      report.videoUrlParityAdminVsLegacyTurso = compareVideoSlotsByEpisodeId(
        admin.episodes,
        legacyTurso.episodes,
      );
      report.unpublishedEpisodes = unpublishedIds.length;
      report.legacyAliasIntegrity = summarizeAliasIntegrity({
        aliases: legacyTurso.aliases,
        animeIds: legacyTurso.animeIds,
        searchAliases: legacyTurso.searchAliases,
      });
      report.aliasParityAdminVsLegacyTurso = {
        catalogAliasMappings: compareIdSets(
          aliasMappingKeys(admin.aliases),
          aliasMappingKeys(legacyTurso.aliases),
        ),
        searchAliasMappings: compareIdSets(
          searchAliasKeys(admin.searchAliases),
          searchAliasKeys(legacyTurso.searchAliases),
        ),
      };
    }
  }

  if (episodesStorage) {
    report.neonEpisodeStorageMetadata = summarizeEpisodeMetadata(
      episodesStorage.episodes,
      admin?.episodes ?? [],
      episodesStorage.animeIds.map((row) => String(row.id)),
    );
  }

  if (core2 && episodesStorage) {
    report.core2MinimalCopyVsEpisodeStorage = compareMetadataCopy(
      episodesStorage.episodes,
      core2,
    );
  }

  logger.log("HIKARI — Auditoria detalhada do split (somente leitura)");
  logger.log("Nenhuma URL de vídeo, thumbnail, ID de Player ou credencial é exibida.");
  logger.log(JSON.stringify(report, null, 2));
  if (failures.length > 0) {
    logger.log("Pendências de conexão/consulta:");
    for (const failure of failures) logger.log("- " + failure);
  }
  logger.log(
    "Resultado: " +
      (failures.length === 0
        ? "consultas read-only concluídas"
        : failures.length + " destino(s) com pendência; relatório parcial acima"),
  );

  return { ok: failures.length === 0, report, failures };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  runSplitDataAudit()
    .then(({ ok }) => {
      if (!ok) process.exitCode = 1;
    })
    .catch(() => {
      console.error("Auditoria interrompida; detalhes omitidos para proteger credenciais.");
      process.exitCode = 1;
    });
}
