export interface KitsuResourceIdentifier {
  id: string;
  type: string;
}

export interface KitsuRelationship {
  data?: KitsuResourceIdentifier | KitsuResourceIdentifier[] | null;
  links?: {
    self?: string;
    related?: string;
  };
}

export interface KitsuResource<TAttrs = Record<string, unknown>> {
  id: string;
  type: string;
  attributes?: TAttrs;
  relationships?: Record<string, KitsuRelationship | undefined>;
}

export interface KitsuJsonApiResponse<TData = KitsuResource | KitsuResource[]> {
  data?: TData;
  included?: KitsuResource[];
  meta?: {
    count?: number;
  };
  links?: {
    first?: string;
    next?: string | null;
    last?: string;
    prev?: string | null;
  };
}

export interface KitsuAnimeAttributes {
  canonicalTitle?: string | null;
  titles?: {
    en?: string | null;
    en_us?: string | null;
    en_jp?: string | null;
    ja_jp?: string | null;
    [key: string]: string | null | undefined;
  } | null;
  abbreviatedTitles?: string[] | null;
  synopsis?: string | null;
  description?: string | null;
  subtype?: string | null;
  status?: string | null;
  episodeCount?: number | null;
  startDate?: string | null;
  endDate?: string | null;
  averageRating?: string | number | null;
  userCount?: number | null;
  youtubeVideoId?: string | null;
  posterImage?: {
    tiny?: string | null;
    small?: string | null;
    medium?: string | null;
    large?: string | null;
    original?: string | null;
  } | null;
  coverImage?: {
    tiny?: string | null;
    small?: string | null;
    large?: string | null;
    original?: string | null;
  } | null;
  nsfw?: boolean | null;
}

export interface KitsuEpisodeAttributes {
  number?: number | null;
  relativeNumber?: number | null;
  seasonNumber?: number | null;
  canonicalTitle?: string | null;
  titles?: {
    en_us?: string | null;
    en_jp?: string | null;
    ja_jp?: string | null;
  } | null;
  synopsis?: string | null;
  description?: string | null;
  airdate?: string | null;
  length?: number | null;
  thumbnail?: string | {
    original?: string | null;
    large?: string | null;
    medium?: string | null;
    small?: string | null;
  } | null;
}

export interface CatalogAnimeRecord {
  id: string;
  title: string;
  anilistId: number | null;
  malId: number | null;
  kitsuId: number;
  titleRomaji: string | null;
  titleEnglish: string | null;
  titleNative: string | null;
  cover: string | null;
  banner: string | null;
  synopsis: string | null;
  format: string | null;
  status: string | null;
  episodesCount: number | null;
  year: number | null;
  season: string | null;
  genres: string[];
  trailerId: string | null;
  title_norm: string;
  search_blob: string;
  hidden: 0 | 1;
  score: number | null;
  popularity: number | null;
  trending: number | null;
  country_of_origin: string | null;
}

export interface CatalogAnimeAliasRecord {
  anime_id: string;
  alias: string;
  alias_norm: string;
}

export interface CatalogAnimeIdAliasRecord {
  old_id: string;
  current_id: string;
  anilist_id: number | null;
  mal_id: number | null;
  kitsu_id: number;
  title_norm: string;
  format: string | null;
  year: number | null;
  is_dubbed: 0 | 1;
}

export interface EntityCharacterRecord {
  id: string;
  name: string;
  nativeName: string | null;
  imageUrl: string | null;
  description: string | null;
}

export interface EntityStudioRecord {
  id: string;
  name: string;
  logoUrl: string | null;
  establishedYear: number | null;
  description: string | null;
}

export interface EntityCompanyRecord {
  id: string;
  name: string;
  logoUrl: string | null;
  website: string | null;
}

export interface EntityPersonRecord {
  id: string;
  name: string;
  nativeName: string | null;
  imageUrl: string | null;
  biography: string | null;
}

export interface EntityAnimeCharacterRelation {
  animeId: string;
  characterId: string;
  role: "main" | "supporting" | "background";
}

export interface EntityCharacterVoiceActorRelation {
  animeId: string;
  characterId: string;
  personId: string;
  language: string;
}

export interface EntityAnimeStudioRelation {
  animeId: string;
  studioId: string;
  isMain: 0 | 1;
}

export interface EntityAnimeCompanyRelation {
  animeId: string;
  companyId: string;
  role: "producer" | "licensor" | "distributor";
}

export interface EntityAnimeStaffRelation {
  animeId: string;
  personId: string;
  role: string;
}

export interface EpisodeSeasonRecord {
  animeId: string;
  number: number;
  title: string;
  position: number;
}

export interface EpisodeRecord {
  id: string;
  animeId: string;
  seasonNumber: number;
  number: number;
  title: string | null;
  duration: string | null;
  synopsis: string | null;
  thumbnail: string | null;
  published: 0 | 1;
  publishedAt: string | null;
}

export interface MappedAnimeBundle {
  kitsuId: number;
  anime: CatalogAnimeRecord;
  aliases: CatalogAnimeAliasRecord[];
  idAliases: CatalogAnimeIdAliasRecord[];
  characters: EntityCharacterRecord[];
  animeCharacters: EntityAnimeCharacterRelation[];
  people: EntityPersonRecord[];
  voiceActors: EntityCharacterVoiceActorRelation[];
  studios: EntityStudioRecord[];
  animeStudios: EntityAnimeStudioRelation[];
  companies: EntityCompanyRecord[];
  animeCompanies: EntityAnimeCompanyRelation[];
  staff: EntityAnimeStaffRelation[];
  seasons: EpisodeSeasonRecord[];
  episodes: EpisodeRecord[];
  warnings: string[];
  coverage: {
    hasMalId: boolean;
    hasAnilistId: boolean;
    hasCover: boolean;
    hasBanner: boolean;
    hasSynopsis: boolean;
    hasSeasonAndYear: boolean;
    externalImageUrls: number;
    unmappedProductionRoles: string[];
    missingEpisodeAirdates: number;
    missingEpisodeSynopses: number;
    unavailableFields: string[];
  };
}

export interface KitsuIncompleteAnimeEntry {
  kitsuId: number;
  canonicalId: string;
  reasons: string[];
}

export interface KitsuImportPartialCommitState {
  animeId: string;
  committedDbs: string[];
  failedDb: string;
  error: string;
}

export interface KitsuImportCheckpoint {
  version: 1;
  startedAt: string;
  updatedAt: string;
  nextPageUrl: string | null;
  pagesCompleted: number;
  processedAnimeIds: string[];
  incompleteAnimeIds?: KitsuIncompleteAnimeEntry[];
  partial?: boolean;
  partialCommitState?: KitsuImportPartialCommitState | null;
  completed: boolean;
}

export interface KitsuImportTableCounts {
  hikariCatalog: {
    catalog_anime: number;
    anime_alias: number;
    catalog_anime_id_alias: number;
  };
  hikariEntities: {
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
  hikariEpisodes: {
    catalog_season: number;
    catalog_episode: number;
    episode_sources_preserved: number;
  };
  hikariPublicRead: {
    public_anime_projection: number;
    public_episode_projection: number;
    public_anime_alias_projection: number;
  };
}

export interface KitsuImportCoverageReport {
  animesTotal: number;
  animesWithMalId: number;
  animesWithAnilistId: number;
  animesWithCover: number;
  animesWithBanner: number;
  animesWithSynopsis: number;
  animesWithSeasonAndYear: number;
  animesWithCharacters: number;
  animesWithVoiceActors: number;
  animesWithStaff: number;
  animesWithStudios: number;
  animesWithCompanies: number;
  animesWithEpisodes: number;
  externalImageUrlsObserved: number;
  missingEpisodeAirdates: number;
  missingEpisodeSynopses: number;
  unmappedProductionRoles: Record<string, number>;
  unavailableFromKitsu: string[];
  unreconstructableRelations: string[];
}

export interface KitsuImportReport {
  mode: "DRY_RUN" | "EXECUTE";
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  source: "https://kitsu.io/api/edge";
  pagesFetched: number;
  animesProcessed: number;
  animesPending: number;
  animesWithTruncatedPagination: number;
  pendingAnimes: KitsuIncompleteAnimeEntry[];
  animesSkippedFromCheckpoint: number;
  failedAnimes: Array<{ kitsuId: number; error: string }>;
  recoveredFailures: number;
  unrecoveredFailures: number;
  mutationsAttempted: number;
  mutationsExecuted: number;
  isPartial: boolean;
  crossDatabaseAtomicity: false;
  crossDatabaseAtomicityNote: string;
  partialCommitState?: KitsuImportPartialCommitState | null;
  counts: KitsuImportTableCounts;
  actualDbCounts?: {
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
  } | null;
  consistencyOk?: boolean | null;
  consistencyIssues?: string[];
  coverage: KitsuImportCoverageReport;
  anomalies: string[];
  checkpointPath: string | null;
  completed: boolean;
  ok: boolean;
  blockingIssues: string[];
  publicReadPlanned?: {
    animeInserts: number;
    animeUpdates: number;
    animeDeletes: number;
    episodeInserts: number;
    episodeUpdates: number;
    episodeDeletes: number;
    aliasInserts: number;
    aliasUpdates: number;
    aliasDeletes: number;
  } | null;
  publicReadReconciled?: boolean;
  publicReadConsistent?: boolean;
  publicReadConsistencyIssues?: string[];
  playbackReassociation?: {
    matchedByExactId: number;
    matchedByAnimeSeasonNumber: number;
    matchedByKitsuIdSeasonNumber: number;
    sourcesReassociated: number;
    sourcesRecreated: number;
    sourcesMaintained: number;
    sourcesSkippedUnresolved: number;
    episodesRestored: number;
    ambiguousCount: number;
    ambiguous: Array<{
      kind: "episode_playback" | "episode_source";
      id: string;
      animeId: string | null;
      seasonNumber: number | null;
      number: number | null;
      kitsuId: number | null;
      reason: string;
      candidateIds?: string[];
    }>;
    pendingCount: number;
    pending: Array<{
      kind: "episode_playback" | "episode_source";
      id: string;
      animeId: string | null;
      seasonNumber: number | null;
      number: number | null;
      kitsuId: number | null;
      reason: string;
      candidateIds?: string[];
    }>;
  } | null;
  orphanEpisodeSourceIds?: string[];
}
