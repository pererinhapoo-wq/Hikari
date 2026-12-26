import type { Client } from "@libsql/client/web";
import { verifyPublicReadProjectionConsistency } from "@/lib/turso-public-read.server";
import type { FourDbClients } from "./replace-content.server";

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
  missingFtsAnimeIds: string[];
  publicReadConsistent: boolean;
  publicReadIssues: string[];
  warnings: string[];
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

async function existingTables(client: Client): Promise<Set<string>> {
  const res = await client.execute(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
  );
  return new Set(res.rows.map((r) => String((r as Record<string, unknown>).name ?? "")));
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
): Promise<FourDbConsistencyReport> {
  const [catTables, entTables, epTables, pubTables] = await Promise.all([
    existingTables(clients.catalog),
    existingTables(clients.entities),
    existingTables(clients.episodes),
    existingTables(clients.publicRead),
  ]);

  const [
    catAnime,
    catAlias,
    catIdAlias,
    catFts,
    entChar,
    entStudio,
    entCompany,
    entPerson,
    entAnimeChar,
    entVa,
    entAnimeStudio,
    entAnimeCompany,
    entAnimeStaff,
    epSeason,
    epEpisode,
    epSources,
    pubAnime,
    pubEpisode,
    pubAlias,
  ] = await Promise.all([
    countIfExists(clients.catalog, catTables, "catalog_anime"),
    countIfExists(clients.catalog, catTables, "anime_alias"),
    countIfExists(clients.catalog, catTables, "catalog_anime_id_alias"),
    countIfExists(clients.catalog, catTables, "catalog_anime_fts"),
    countIfExists(clients.entities, entTables, "catalog_character"),
    countIfExists(clients.entities, entTables, "catalog_studio"),
    countIfExists(clients.entities, entTables, "catalog_company"),
    countIfExists(clients.entities, entTables, "catalog_person"),
    countIfExists(clients.entities, entTables, "anime_character"),
    countIfExists(clients.entities, entTables, "character_voice_actor"),
    countIfExists(clients.entities, entTables, "anime_studio"),
    countIfExists(clients.entities, entTables, "anime_company"),
    countIfExists(clients.entities, entTables, "anime_staff"),
    countIfExists(clients.episodes, epTables, "catalog_season"),
    countIfExists(clients.episodes, epTables, "catalog_episode"),
    countIfExists(clients.episodes, epTables, "episode_sources"),
    countIfExists(clients.publicRead, pubTables, "public_anime_projection"),
    countIfExists(clients.publicRead, pubTables, "public_episode_projection"),
    countIfExists(clients.publicRead, pubTables, "public_anime_alias_projection"),
  ]);

  const warnings: string[] = [];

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

  // 3. Check orphan entity animeIds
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

  // 4. Check orphan episode/season animeIds
  const seasonAnimeIds = await distinctStrings(clients.episodes, epTables, "catalog_season", "animeId");
  const orphanSeasonAnimeIds = seasonAnimeIds.filter((id) => !catalogAnimeIds.has(id));

  const epAnimeIds = await distinctStrings(clients.episodes, epTables, "catalog_episode", "animeId");
  const orphanEpisodeAnimeIds = epAnimeIds.filter((id) => !catalogAnimeIds.has(id));

  // 5. Check orphan episode_sources referencing missing episodes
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

  // 6. Check FTS5 coverage in hikari-catalog
  let missingFtsAnimeIds: string[] = [];
  if (catTables.has("catalog_anime_fts") && catTables.has("catalog_anime")) {
    const ftsIds = new Set(
      await distinctStrings(clients.catalog, catTables, "catalog_anime_fts", "anime_id"),
    );
    missingFtsAnimeIds = Array.from(catalogAnimeIds).filter((id) => !ftsIds.has(id));
  }

  // 7. Public Read consistency check (no Neon, no Admin)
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

  const ok =
    Object.keys(legacyEntityRowsInCatalog).length === 0 &&
    orphanEntityAnimeIds.length === 0 &&
    orphanSeasonAnimeIds.length === 0 &&
    orphanEpisodeAnimeIds.length === 0 &&
    orphanEpisodeSourceIds.length === 0 &&
    missingFtsAnimeIds.length === 0 &&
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
    missingFtsAnimeIds,
    publicReadConsistent,
    publicReadIssues,
    warnings,
  };
}
