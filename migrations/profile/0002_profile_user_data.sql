-- HIKARI PROFILE DB (0002)
-- Dados de usuário transferidos do antigo CORE para PROFILE.
-- Sem FKs para tabelas de autenticação ou catálogo: esses dados vivem em bancos separados.
-- A transferência de registros é feita por workflow próprio; esta migration cria apenas o schema.

create table if not exists "user_favorite" (
  "id" text not null primary key,
  "userId" text not null,
  "targetType" text not null
    check ("targetType" in ('anime', 'character', 'studio', 'company', 'person')),
  "animeId" text,
  "characterId" text,
  "studioId" text,
  "companyId" text,
  "personId" text,
  "position" integer not null default 0 check ("position" >= 0),
  "createdAt" timestamptz not null default current_timestamp,
  check (
    ("targetType" = 'anime' and "animeId" is not null and "characterId" is null and "studioId" is null and "companyId" is null and "personId" is null)
    or ("targetType" = 'character' and "characterId" is not null and "animeId" is null and "studioId" is null and "companyId" is null and "personId" is null)
    or ("targetType" = 'studio' and "studioId" is not null and "animeId" is null and "characterId" is null and "companyId" is null and "personId" is null)
    or ("targetType" = 'company' and "companyId" is not null and "animeId" is null and "characterId" is null and "studioId" is null and "personId" is null)
    or ("targetType" = 'person' and "personId" is not null and "animeId" is null and "characterId" is null and "studioId" is null and "companyId" is null)
  )
);
create unique index if not exists "user_favorite_user_anime_uidx" on "user_favorite" ("userId", "animeId") where "animeId" is not null;
create unique index if not exists "user_favorite_user_character_uidx" on "user_favorite" ("userId", "characterId") where "characterId" is not null;
create unique index if not exists "user_favorite_user_studio_uidx" on "user_favorite" ("userId", "studioId") where "studioId" is not null;
create unique index if not exists "user_favorite_user_company_uidx" on "user_favorite" ("userId", "companyId") where "companyId" is not null;
create unique index if not exists "user_favorite_user_person_uidx" on "user_favorite" ("userId", "personId") where "personId" is not null;
create index if not exists "user_favorite_user_type_pos_idx" on "user_favorite" ("userId", "targetType", "position" asc);

create table if not exists "user_anime_tracking" (
  "userId" text not null,
  "animeId" text not null,
  "status" text not null default 'planning' check ("status" in ('watching', 'completed', 'planning', 'on_hold', 'dropped')),
  "score" numeric(3,1) check ("score" is null or ("score" >= 0 and "score" <= 10)),
  "episodesWatched" integer not null default 0 check ("episodesWatched" >= 0),
  "animeSnapshot" jsonb,
  "startedAt" timestamptz,
  "completedAt" timestamptz,
  "createdAt" timestamptz not null default current_timestamp,
  "updatedAt" timestamptz not null default current_timestamp,
  primary key ("userId", "animeId")
);
create index if not exists "user_anime_tracking_user_status_idx" on "user_anime_tracking" ("userId", "status", "updatedAt" desc);
create index if not exists "user_anime_tracking_user_updated_idx" on "user_anime_tracking" ("userId", "updatedAt" desc);

create table if not exists "user_custom_list" (
  "id" text not null primary key,
  "userId" text not null,
  "title" text not null check (length(trim("title")) > 0),
  "description" text,
  "isPublic" boolean not null default true,
  "createdAt" timestamptz not null default current_timestamp,
  "updatedAt" timestamptz not null default current_timestamp
);
create index if not exists "user_custom_list_user_updated_idx" on "user_custom_list" ("userId", "updatedAt" desc);

create table if not exists "user_custom_list_item" (
  "listId" text not null references "user_custom_list" ("id") on delete cascade,
  "animeId" text not null,
  "position" integer not null default 0 check ("position" >= 0),
  "animeSnapshot" jsonb,
  "addedAt" timestamptz not null default current_timestamp,
  primary key ("listId", "animeId")
);
create index if not exists "user_custom_list_item_order_idx" on "user_custom_list_item" ("listId", "position", "addedAt");

create table if not exists "user_episode_progress" (
  "userId" text not null,
  "animeId" text not null,
  "episodeId" text not null,
  "episodeNumber" integer not null check ("episodeNumber" >= 0),
  "currentTime" integer not null default 0 check ("currentTime" >= 0),
  "duration" integer,
  "accumulatedTime" integer not null default 0 check ("accumulatedTime" >= 0),
  "accumulatedRemainderMs" integer not null default 0 check ("accumulatedRemainderMs" between 0 and 999),
  "autoCompleteSuppressed" boolean not null default false,
  "playbackSessionId" text,
  "updatedAt" timestamptz not null default current_timestamp,
  primary key ("userId", "animeId", "episodeId"),
  check ("duration" is null or "duration" > 0),
  check ("duration" is null or "currentTime" <= "duration"),
  check ("duration" is null or "accumulatedTime" <= "duration")
);
create index if not exists "user_episode_progress_user_updated_idx" on "user_episode_progress" ("userId", "updatedAt" desc);

create table if not exists "user_watched_episode" (
  "userId" text not null,
  "animeId" text not null,
  "episodeId" text not null,
  "episodeNumber" integer not null check ("episodeNumber" >= 0),
  "origin" text not null check ("origin" in ('playback', 'manual')),
  "watchedAt" timestamptz not null default current_timestamp,
  primary key ("userId", "animeId", "episodeId")
);
create index if not exists "user_watched_episode_user_anime_recent_idx" on "user_watched_episode" ("userId", "animeId", "watchedAt" desc);
create index if not exists "user_watched_episode_user_recent_idx" on "user_watched_episode" ("userId", "watchedAt" desc);

-- Preserve the CORE snapshot payload stored with anime favorites.
ALTER TABLE "user_favorite" ADD COLUMN IF NOT EXISTS "animeSnapshot" jsonb;
