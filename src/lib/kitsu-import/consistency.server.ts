import type { Client } from "@libsql/client/web";
import { verifyPublicReadProjectionConsistency } from "@/lib/turso-public-read.server";
import {
  EXPECTED_INDEXES_BY_DB,
  EXPECTED_TRIGGERS_BY_DB,
  REQUIRED_TABLES_BY_DB,
} from "./backup-restore.server";
import type { FourDbClients, ManagedTursoDbName } from "./replace-content.server";

export interface FourDbConsistencyReport {
  ok: boolean;
  checkedAt: string;
  counts: {
    catalog: {
      catalog_anime: number;
      anime_alias: number;
      catalog_anime_id_alias: number;
      catalog_anime_fts: number;
    };
    entities: {
      catalog_character: number;
      catalog_studio: number;
      catalog_company: number;
      catalog_person: number;
      anime_character: number;
      character_voice_actor: number;
      anime_studio: number;
      anime_company: number;
      anime_staff: number;
    };
    episodes: {
      catalog_season: number;
      catalog_episode: number;
      episode_sources: number;
    };
    publicRead: {
      public_anime_projection: number;
      public_episode_projection: number;
      public_anime_alias_projection: number;
    };
  };
  legacyEntityRowsInCatalog: Record<string, number>;
  orphanEntityAnimeIds: string[];
  orphanEpisodeAnimeIds: string[];
  orphanSeasonAnimeIds: string[];
  orphanEpisodeSourceIds: string[];
  orphanAnimeAliasIds: string[];
  orphanIdAliasCurrentIds: string[];
  orphanAnimeCharacterIds: string[];
  orphanVoiceActorRefs: string[];
  orphanAnimeStudioIds: string[];
  orphanAnimeCompanyIds: string[];
  orphanAnimeStaffPersonIds: string[];
  orphanEpisodeSeasonKeys: string[];
  missingFtsAnimeIds: string[];
  orphanFtsAnimeIds: string[];
  duplicateFtsAnimeIds: string[];
  fts5Integrity: {
    checked: boolean;
    ok: boolean;
    error?: string;
  };
  missingRequiredTables: Record<ManagedTursoDbName, string[]>;
  missingExpectedIndexes: Record<ManagedTursoDbName, string[]>;
  missingExpectedTriggers: Record<ManagedTursoDbName, string[]>;
  migrationsCountByDb: Record<ManagedTursoDbName, number>;
  publicReadConsistent: boolean;
  publicReadIssues: string[];
  warnings: string[];
}

export interface ValidateFourDbConsistencyOptions {
  /** Executa INSERT ... VALUES('integrity-check') na tabela FTS5 (desabilitar apenas em proxy somente leitura). */
  checkFts5InternalIntegrity?: boolean;
}

const LEGACY_CATALOG_ENTITY_TABLES = [
  "catalog_character",
  "catalog_studio",
  "catalog_company",
  "catalog_person",
  "anime_character",
  "character_voice_actor",
  "anime_studio",
  "anime_company",
  "anime_staff",
] as const;

async function inspectObjects(client: Client): Promise<{
  tables: Set<string>;
  indexes: Set<string>;
  triggers: Set<string>;
}> {
  const res = await client.execute(
    "SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND NOT (type = 'table' AND name LIKE 'catalog_anime_fts_%')",
  );
  const tables = new Set<string>();
  const indexes = new Set<string>();
  const triggers = new Set<string>();
  for (const raw of res.rows) {
    const r = raw as Record<string, unknown>;
    const type = String(r.type ?? "");
    const name = String(r.name ?? "");
    if (!name) continue;
    if (type === "table") tables.add(name);
    else if (type === "index") indexes.add(name);
    else if (type === "trigger") triggers.add(name);
  }
  return { tables, indexes, triggers };
}

async function countIfExists(
  client: Client,
  tables: Set<string>,
  table: string,
): Promise<number> {
  if (!tables.has(table)) return 0;
  const res = await client.execute(`SELECT COUNT(*) AS cnt FROM "${table}"`);
  return Number((res.rows[0] as Record<string, unknown> | undefined)?.cnt ?? 0);
}

async function distinctStrings(
  client: Client,
  tables: Set<string>,
  table: string,
  column: string,
): Promise<string[]> {
  if (!tables.has(table)) return [];
  const res = await client.execute(`SELECT DISTINCT "${column}" AS val FROM "${table}"`);
  return res.rows
    .map((r) => String((r as Record<string, unknown>).val ?? "").trim())
    .filter(Boolean);
}

export async function validateFourDbConsistency(
  clients: FourDbClients,
  options: ValidateFourDbConsistencyOptions = {},
): Promise<FourDbConsistencyReport> {
  const checkFts5InternalIntegrity = options.checkFts5InternalIntegrity !== false;

  const [catObj, entObj, epObj, pubObj] = await Promise.all([
    inspectObjects(clients.catalog),
    inspectObjects(clients.entities),
    inspectObjects(clients.episodes),
    inspectObjects(clients.publicRead),
  ]);

  const catTables = catObj.tables;
  const entTables = entObj.tables;
  const epTables = epObj.tables;
  const pubTables = pubObj.tables;

  const [
    catAnime,
    catAlias,
    catIdAlias,
    catFts,
    catMigrations,
    entChar,
    entStudio,
    entCompany,
    entPerson,
    entAnimeChar,
    entVa,
    entAnimeStudio,
    entAnimeCompany,
    entAnimeStaff,
    entMigrations,
    epSeason,
    epEpisode,
    epSources,
    epMigrations,
    pubAnime,
    pubEpisode,
    pubAlias,
    pubMigrations,
  ] = await Promise.all([
    countIfExists(clients.catalog, catTables, "catalog_anime"),
    countIfExists(clients.catalog, catTables, "anime_alias"),
    countIfExists(clients.catalog, catTables, "catalog_anime_id_alias"),
    countIfExists(clients.catalog, catTables, "catalog_anime_fts"),
    countIfExists(clients.catalog, catTables, "_turso_migrations"),
    countIfExists(clients.entities, entTables, "catalog_character"),
    countIfExists(clients.entities, entTables, "catalog_studio"),
    countIfExists(clients.entities, entTables, "catalog_company"),
    countIfExists(clients.entities, entTables, "catalog_person"),
    countIfExists(clients.entities, entTables, "anime_character"),
    countIfExists(clients.entities, entTables, "character_voice_actor"),
    countIfExists(clients.entities, entTables, "anime_studio"),
    countIfExists(clients.entities, entTables, "anime_company"),
    countIfExists(clients.entities, entTables, "anime_staff"),
    countIfExists(clients.entities, entTables, "_turso_migrations"),
    countIfExists(clients.episodes, epTables, "catalog_season"),
    countIfExists(clients.episodes, epTables, "catalog_episode"),
    countIfExists(clients.episodes, epTables, "episode_sources"),
    countIfExists(clients.episodes, epTables, "_turso_migrations"),
    countIfExists(clients.publicRead, pubTables, "public_anime_projection"),
    countIfExists(clients.publicRead, pubTables, "public_episode_projection"),
    countIfExists(clients.publicRead, pubTables, "public_anime_alias_projection"),
    countIfExists(clients.publicRead, pubTables, "_turso_migrations"),
  ]);

  const warnings: string[] = [];

  // Structural checks (tables, indexes, triggers, migrations)
  const missingRequiredTables: Record<ManagedTursoDbName, string[]> = {
    "hikari-catalog": REQUIRED_TABLES_BY_DB["hikari-catalog"].filter((t) => !catTables.has(t)),
    "hikari-entities": REQUIRED_TABLES_BY_DB["hikari-entities"].filter((t) => !entTables.has(t)),
    "hikari-episodes": REQUIRED_TABLES_BY_DB["hikari-episodes"].filter((t) => !epTables.has(t)),
    "hikari-public-read": REQUIRED_TABLES_BY_DB["hikari-public-read"].filter(
      (t) => !pubTables.has(t),
    ),
  };
  const catExpectedIndexes = catTables.has("anime_character")
    ? EXPECTED_INDEXES_BY_DB["hikari-catalog"]
    : EXPECTED_INDEXES_BY_DB["hikari-catalog"].filter(
        (name) =>
          !name.startsWith("anime_character_") &&
          !name.startsWith("character_voice_actor_") &&
          !name.startsWith("anime_studio_") &&
          !name.startsWith("anime_company_") &&
          !name.startsWith("anime_staff_"),
      );
  const missingExpectedIndexes: Record<ManagedTursoDbName, string[]> = {
    "hikari-catalog": catExpectedIndexes.filter((idx) => !catObj.indexes.has(idx)),
    "hikari-entities": EXPECTED_INDEXES_BY_DB["hikari-entities"].filter(
      (idx) => !entObj.indexes.has(idx),
    ),
    "hikari-episodes": EXPECTED_INDEXES_BY_DB["hikari-episodes"].filter(
      (idx) => !epObj.indexes.has(idx),
    ),
    "hikari-public-read": EXPECTED_INDEXES_BY_DB["hikari-public-read"].filter(
      (idx) => !pubObj.indexes.has(idx),
    ),
  };
  const missingExpectedTriggers: Record<ManagedTursoDbName, string[]> = {
    "hikari-catalog": EXPECTED_TRIGGERS_BY_DB["hikari-catalog"].filter(
      (trg) => !catObj.triggers.has(trg),
    ),
    "hikari-entities": [],
    "hikari-episodes": [],
    "hikari-public-read": [],
  };
  const migrationsCountByDb: Record<ManagedTursoDbName, number> = {
    "hikari-catalog": catMigrations,
    "hikari-entities": entMigrations,
    "hikari-episodes": epMigrations,
    "hikari-public-read": pubMigrations,
  };

  // 1. Check duplicated entity rows inside hikari-catalog (MUST be 0)
  const legacyEntityRowsInCatalog: Record<string, number> = {};
  for (const tbl of LEGACY_CATALOG_ENTITY_TABLES) {
    if (catTables.has(tbl)) {
      const cnt = await countIfExists(clients.catalog, catTables, tbl);
      if (cnt > 0) {
        legacyEntityRowsInCatalog[tbl] = cnt;
        warnings.push(
          `Duplicação detectada: hikari-catalog.${tbl} contém ${cnt} registro(s); entidades devem viver apenas em hikari-entities.`,
        );
      }
    }
  }

  // 2. Load canonical anime IDs from hikari-catalog
  const catalogAnimeIds = new Set(
    await distinctStrings(clients.catalog, catTables, "catalog_anime", "id"),
  );

  // 3. Check anime_alias & catalog_anime_id_alias orphans inside hikari-catalog
  const aliasAnimeIds = await distinctStrings(clients.catalog, catTables, "anime_alias", "anime_id");
  const orphanAnimeAliasIds = aliasAnimeIds.filter((id) => !catalogAnimeIds.has(id));

  const idAliasCurrentIds = await distinctStrings(
    clients.catalog,
    catTables,
    "catalog_anime_id_alias",
    "current_id",
  );
  const orphanIdAliasCurrentIds = idAliasCurrentIds.filter((id) => !catalogAnimeIds.has(id));

  // 4. Check orphan entity animeIds
  const entAnimeIdCandidates = new Set<string>();
  for (const tbl of [
    "anime_character",
    "character_voice_actor",
    "anime_studio",
    "anime_company",
    "anime_staff",
  ]) {
    const ids = await distinctStrings(clients.entities, entTables, tbl, "animeId");
    for (const id of ids) entAnimeIdCandidates.add(id);
  }
  const orphanEntityAnimeIds = Array.from(entAnimeIdCandidates).filter(
    (id) => !catalogAnimeIds.has(id),
  );

  // 4b. Check entity relation internal referential integrity
  const [charIds, personIds, studioIds, companyIds] = await Promise.all([
    distinctStrings(clients.entities, entTables, "catalog_character", "id").then((l) => new Set(l)),
    distinctStrings(clients.entities, entTables, "catalog_person", "id").then((l) => new Set(l)),
    distinctStrings(clients.entities, entTables, "catalog_studio", "id").then((l) => new Set(l)),
    distinctStrings(clients.entities, entTables, "catalog_company", "id").then((l) => new Set(l)),
  ]);

  const animeCharKeys = new Set<string>();
  const orphanAnimeCharacterIds: string[] = [];
  if (entTables.has("anime_character")) {
    const res = await clients.entities.execute(
      `SELECT "animeId", "characterId" FROM "anime_character"`,
    );
    for (const raw of res.rows) {
      const r = raw as Record<string, unknown>;
      const aid = String(r.animeId ?? "");
      const cid = String(r.characterId ?? "");
      animeCharKeys.add(`${aid}::${cid}`);
      if (!charIds.has(cid)) orphanAnimeCharacterIds.push(`${aid}::${cid}`);
    }
  }

  const orphanVoiceActorRefs: string[] = [];
  if (entTables.has("character_voice_actor")) {
    const res = await clients.entities.execute(
      `SELECT "animeId", "characterId", "personId" FROM "character_voice_actor"`,
    );
    for (const raw of res.rows) {
      const r = raw as Record<string, unknown>;
      const aid = String(r.animeId ?? "");
      const cid = String(r.characterId ?? "");
      const pid = String(r.personId ?? "");
      if (!personIds.has(pid) || !animeCharKeys.has(`${aid}::${cid}`)) {
        orphanVoiceActorRefs.push(`${aid}::${cid}::${pid}`);
      }
    }
  }

  const orphanAnimeStudioIds = (
    await distinctStrings(clients.entities, entTables, "anime_studio", "studioId")
  ).filter((id) => !studioIds.has(id));

  const orphanAnimeCompanyIds = (
    await distinctStrings(clients.entities, entTables, "anime_company", "companyId")
  ).filter((id) => !companyIds.has(id));

  const orphanAnimeStaffPersonIds = (
    await distinctStrings(clients.entities, entTables, "anime_staff", "personId")
  ).filter((id) => !personIds.has(id));

  // 5. Check orphan episode/season animeIds and episode->season consistency
  const seasonAnimeIds = await distinctStrings(
    clients.episodes,
    epTables,
    "catalog_season",
    "animeId",
  );
  const orphanSeasonAnimeIds = seasonAnimeIds.filter((id) => !catalogAnimeIds.has(id));

  const epAnimeIds = await distinctStrings(
    clients.episodes,
    epTables,
    "catalog_episode",
    "animeId",
  );
  const orphanEpisodeAnimeIds = epAnimeIds.filter((id) => !catalogAnimeIds.has(id));

  const orphanEpisodeSeasonKeys: string[] = [];
  if (epTables.has("catalog_season") && epTables.has("catalog_episode")) {
    const seasonKeys = new Set<string>();
    const sRes = await clients.episodes.execute(`SELECT "animeId", "number" FROM "catalog_season"`);
    for (const raw of sRes.rows) {
      const r = raw as Record<string, unknown>;
      seasonKeys.add(`${String(r.animeId ?? "")}::${Number(r.number ?? 0)}`);
    }
    const eRes = await clients.episodes.execute(
      `SELECT DISTINCT "animeId", "seasonNumber" FROM "catalog_episode"`,
    );
    for (const raw of eRes.rows) {
      const r = raw as Record<string, unknown>;
      const key = `${String(r.animeId ?? "")}::${Number(r.seasonNumber ?? 1)}`;
      if (!seasonKeys.has(key)) orphanEpisodeSeasonKeys.push(key);
    }
  }

  // 6. Check orphan episode_sources referencing missing episodes
  let orphanEpisodeSourceIds: string[] = [];
  if (epTables.has("episode_sources") && epTables.has("catalog_episode")) {
    const epIds = new Set(
      await distinctStrings(clients.episodes, epTables, "catalog_episode", "id"),
    );
    const srcRes = await clients.episodes.execute(
      'SELECT "id", "episode_id" FROM "episode_sources"',
    );
    orphanEpisodeSourceIds = srcRes.rows
      .filter((r) => !epIds.has(String((r as Record<string, unknown>).episode_id ?? "")))
      .map((r) => String((r as Record<string, unknown>).id ?? ""));
  }

  // 7. Check FTS5 coverage, orphans, duplicates & internal integrity-check in hikari-catalog
  let missingFtsAnimeIds: string[] = [];
  let orphanFtsAnimeIds: string[] = [];
  let duplicateFtsAnimeIds: string[] = [];
  const fts5Integrity: FourDbConsistencyReport["fts5Integrity"] = {
    checked: false,
    ok: true,
  };

  if (catTables.has("catalog_anime_fts") && catTables.has("catalog_anime")) {
    const ftsRes = await clients.catalog.execute(
      `SELECT "anime_id" FROM "catalog_anime_fts"`,
    );
    const countsById = new Map<string, number>();
    for (const raw of ftsRes.rows) {
      const id = String((raw as Record<string, unknown>).anime_id ?? "").trim();
      if (!id) continue;
      countsById.set(id, (countsById.get(id) ?? 0) + 1);
    }
    missingFtsAnimeIds = Array.from(catalogAnimeIds).filter((id) => !countsById.has(id));
    orphanFtsAnimeIds = Array.from(countsById.keys()).filter((id) => !catalogAnimeIds.has(id));
    duplicateFtsAnimeIds = Array.from(countsById.entries())
      .filter(([, count]) => count > 1)
      .map(([id]) => id);

    if (checkFts5InternalIntegrity) {
      fts5Integrity.checked = true;
      try {
        await clients.catalog.execute(
          `INSERT INTO "catalog_anime_fts"("catalog_anime_fts") VALUES('integrity-check')`,
        );
        fts5Integrity.ok = true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/DRY-RUN bloqueou/i.test(msg)) {
          fts5Integrity.checked = false;
          fts5Integrity.ok = true;
          warnings.push("FTS5 internal integrity-check ignorado em proxy somente leitura.");
        } else {
          fts5Integrity.ok = false;
          fts5Integrity.error = msg;
        }
      }
    }
  } else if (catTables.has("catalog_anime")) {
    fts5Integrity.checked = true;
    fts5Integrity.ok = false;
    fts5Integrity.error = "Tabela virtual catalog_anime_fts ausente em hikari-catalog";
  }

  // 8. Public Read consistency check (no Neon, no Admin)
  let publicReadConsistent = false;
  const publicReadIssues: string[] = [];
  try {
    const pr = await verifyPublicReadProjectionConsistency({
      catalogClientOverride: clients.catalog,
      episodesClientOverride: clients.episodes,
      publicReadClientOverride: clients.publicRead,
      bypassReadinessCache: true,
    });
    publicReadConsistent = pr.ok;
    if (pr.missingAnimeIds.length > 0) {
      publicReadIssues.push(`public_anime_projection ausentes: ${pr.missingAnimeIds.length}`);
    }
    if (pr.orphanAnimeIds.length > 0) {
      publicReadIssues.push(`public_anime_projection órfãos: ${pr.orphanAnimeIds.length}`);
    }
    if (pr.staleAnimeIds.length > 0) {
      publicReadIssues.push(`public_anime_projection divergentes: ${pr.staleAnimeIds.length}`);
    }
    if (pr.missingEpisodeIds.length > 0) {
      publicReadIssues.push(`public_episode_projection ausentes: ${pr.missingEpisodeIds.length}`);
    }
    if (pr.orphanEpisodeIds.length > 0) {
      publicReadIssues.push(`public_episode_projection órfãos: ${pr.orphanEpisodeIds.length}`);
    }
    if (pr.staleEpisodeIds.length > 0) {
      publicReadIssues.push(`public_episode_projection divergentes: ${pr.staleEpisodeIds.length}`);
    }
    if (pr.missingAliasOldIds.length > 0) {
      publicReadIssues.push(`public_anime_alias_projection ausentes: ${pr.missingAliasOldIds.length}`);
    }
    if (pr.orphanAliasOldIds.length > 0) {
      publicReadIssues.push(`public_anime_alias_projection órfãos: ${pr.orphanAliasOldIds.length}`);
    }
    if (pr.staleAliasOldIds.length > 0) {
      publicReadIssues.push(`public_anime_alias_projection divergentes: ${pr.staleAliasOldIds.length}`);
    }
  } catch (err) {
    publicReadIssues.push(
      `Falha ao verificar Public Read: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const hasMissingStructures =
    Object.values(missingRequiredTables).some((arr) => arr.length > 0) ||
    Object.values(missingExpectedIndexes).some((arr) => arr.length > 0) ||
    Object.values(missingExpectedTriggers).some((arr) => arr.length > 0) ||
    Object.values(migrationsCountByDb).some((cnt) => cnt <= 0);

  const ok =
    !hasMissingStructures &&
    Object.keys(legacyEntityRowsInCatalog).length === 0 &&
    orphanEntityAnimeIds.length === 0 &&
    orphanSeasonAnimeIds.length === 0 &&
    orphanEpisodeAnimeIds.length === 0 &&
    orphanEpisodeSourceIds.length === 0 &&
    orphanAnimeAliasIds.length === 0 &&
    orphanIdAliasCurrentIds.length === 0 &&
    orphanAnimeCharacterIds.length === 0 &&
    orphanVoiceActorRefs.length === 0 &&
    orphanAnimeStudioIds.length === 0 &&
    orphanAnimeCompanyIds.length === 0 &&
    orphanAnimeStaffPersonIds.length === 0 &&
    orphanEpisodeSeasonKeys.length === 0 &&
    missingFtsAnimeIds.length === 0 &&
    orphanFtsAnimeIds.length === 0 &&
    duplicateFtsAnimeIds.length === 0 &&
    fts5Integrity.ok &&
    publicReadConsistent;

  return {
    ok,
    checkedAt: new Date().toISOString(),
    counts: {
      catalog: {
        catalog_anime: catAnime,
        anime_alias: catAlias,
        catalog_anime_id_alias: catIdAlias,
        catalog_anime_fts: catFts,
      },
      entities: {
        catalog_character: entChar,
        catalog_studio: entStudio,
        catalog_company: entCompany,
        catalog_person: entPerson,
        anime_character: entAnimeChar,
        character_voice_actor: entVa,
        anime_studio: entAnimeStudio,
        anime_company: entAnimeCompany,
        anime_staff: entAnimeStaff,
      },
      episodes: {
        catalog_season: epSeason,
        catalog_episode: epEpisode,
        episode_sources: epSources,
      },
      publicRead: {
        public_anime_projection: pubAnime,
        public_episode_projection: pubEpisode,
        public_anime_alias_projection: pubAlias,
      },
    },
    legacyEntityRowsInCatalog,
    orphanEntityAnimeIds,
    orphanEpisodeAnimeIds,
    orphanSeasonAnimeIds,
    orphanEpisodeSourceIds,
    orphanAnimeAliasIds,
    orphanIdAliasCurrentIds,
    orphanAnimeCharacterIds,
    orphanVoiceActorRefs,
    orphanAnimeStudioIds,
    orphanAnimeCompanyIds,
    orphanAnimeStaffPersonIds,
    orphanEpisodeSeasonKeys,
    missingFtsAnimeIds,
    orphanFtsAnimeIds,
    duplicateFtsAnimeIds,
    fts5Integrity,
    missingRequiredTables,
    missingExpectedIndexes,
    missingExpectedTriggers,
    migrationsCountByDb,
    publicReadConsistent,
    publicReadIssues,
    warnings,
  };
}
