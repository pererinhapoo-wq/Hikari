-- HIKARI PROFILE DB (0001)
-- Independent visual and public profile schema (no FK to CORE "user", no "role", no "profile_report").

create table if not exists "profile" (
  "userId" text not null primary key,
  "nick" text,
  "displayName" text,
  "bio" text,
  "favorites" text,
  "avatarUrl" text,
  "bannerUrl" text,
  "accountType" text not null default 'public' check ("accountType" in ('public', 'private')),
  "allowFollowers" boolean not null default true,
  "privacyLists" text not null default 'public' check ("privacyLists" in ('public', 'followers', 'private')),
  "privacyFavorites" text not null default 'public' check ("privacyFavorites" in ('public', 'followers', 'private')),
  "privacyHistory" text not null default 'public' check ("privacyHistory" in ('public', 'followers', 'private')),
  "privacyComments" text not null default 'public' check ("privacyComments" in ('public', 'followers', 'private')),
  "privacyFollowers" text not null default 'public' check ("privacyFollowers" in ('public', 'followers', 'private')),
  "isVerified" boolean not null default false,
  "verifiedBlue" boolean not null default false,
  "badgeH" boolean not null default false,
  "badgeAdmin" boolean not null default false,
  "badgeNexus" boolean not null default false,
  "createdAt" timestamptz default CURRENT_TIMESTAMP not null,
  "updatedAt" timestamptz default CURRENT_TIMESTAMP not null
);

create unique index if not exists "profile_nick_unique_idx"
  on "profile" (lower("nick"))
  where "nick" is not null;
