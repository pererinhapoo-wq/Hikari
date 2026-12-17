import { createHash } from "node:crypto";
import { z } from "zod";
import type { Sql } from "@/lib/db";
import type { AnimeCharacter, AnimeStaff } from "@/lib/types";
import { parsePositiveIntId } from "@/lib/anime-identity";

export interface SerializedRelatedStudio {
  id?: string;
  name: string;
  isMain?: boolean;
}

export interface SerializedRelatedCompany {
  id?: string;
  name: string;
}

export interface SerializedRelatedVoiceActor {
  id: string;
  numericId?: number;
  name: string;
  nativeName?: string | null;
  image?: string | null;
  language: string | null;
}

export interface SerializedRelatedCharacter {
  id: string;
  numericId?: number;
  name: string;
  nativeName?: string | null;
  image?: string | null;
  role?: "MAIN" | "SUPPORTING" | "BACKGROUND";
  voiceActors?: SerializedRelatedVoiceActor[];
}

export interface SerializedRelatedStaff {
  id: string;
  numericId?: number;
  name: string;
  role: string;
  image?: string | null;
}

export interface SerializedRelatedEntities {
  studios?: SerializedRelatedStudio[];
  producers?: SerializedRelatedCompany[];
  licensors?: SerializedRelatedCompany[];
  characters?: SerializedRelatedCharacter[];
  staff?: SerializedRelatedStaff[];
}

export interface PersistAnimeMetadataInput {
  tags?: string[] | null;
  studios?: Array<string | { id?: string | number | null; name: string; isMain?: boolean }> | null;
  producers?: Array<string | { id?: string | number | null; name: string }> | null;
  licensors?: Array<string | { id?: string | number | null; name: string }> | null;
  characters?: AnimeCharacter[] | null;
  staff?: AnimeStaff[] | null;
}

const namedStringOrObjectSchema = z.union([
  z.string().max(255),
  z.object({
    id: z.union([z.string(), z.number()]).optional().nullable(),
    name: z.string().max(255),
    isMain: z.boolean().optional(),
  }),
]);

const voiceActorInputSchema = z.object({
  id: z.union([z.string(), z.number()]).optional().nullable(),
  name: z.union([
    z.string().max(255),
    z.object({
      full: z.string().max(255).optional().nullable(),
      native: z.string().max(255).optional().nullable(),
      userPreferred: z.string().max(255).optional().nullable(),
    }),
  ]),
  image: z
    .union([
      z.string().max(2048),
      z.object({
        large: z.string().max(2048).optional().nullable(),
        medium: z.string().max(2048).optional().nullable(),
      }),
    ])
    .optional()
    .nullable(),
  language: z.string().max(64).optional().nullable(),
});

const characterInputSchema = z.object({
  id: z.union([z.string(), z.number()]).optional().nullable(),
  name: z.union([
    z.string().max(255),
    z.object({
      full: z.string().max(255).optional().nullable(),
      native: z.string().max(255).optional().nullable(),
      userPreferred: z.string().max(255).optional().nullable(),
    }),
  ]),
  image: z
    .union([
      z.string().max(2048),
      z.object({
        large: z.string().max(2048).optional().nullable(),
        medium: z.string().max(2048).optional().nullable(),
      }),
    ])
    .optional()
    .nullable(),
  role: z.string().max(32).optional().nullable(),
  voiceActors: z.array(voiceActorInputSchema).optional().nullable(),
});

const staffInputSchema = z.object({
  id: z.union([z.string(), z.number()]).optional().nullable(),
  name: z.union([
    z.string().max(255),
    z.object({
      full: z.string().max(255).optional().nullable(),
      native: z.string().max(255).optional().nullable(),
      userPreferred: z.string().max(255).optional().nullable(),
    }),
  ]),
  role: z.string().max(160).optional().nullable(),
  image: z
    .union([
      z.string().max(2048),
      z.object({
        large: z.string().max(2048).optional().nullable(),
        medium: z.string().max(2048).optional().nullable(),
      }),
    ])
    .optional()
    .nullable(),
});

export const catalogMetadataZodShape = {
  tags: z.array(z.string().max(128)).optional().nullable(),
  studios: z.array(namedStringOrObjectSchema).optional().nullable(),
  producers: z.array(namedStringOrObjectSchema).optional().nullable(),
  licensors: z.array(namedStringOrObjectSchema).optional().nullable(),
  characters: z.array(characterInputSchema).optional().nullable(),
  staff: z.array(staffInputSchema).optional().nullable(),
};

export function toNumericEntityId(rawId: string | number | null | undefined): number {
  if (typeof rawId === "number" && Number.isFinite(rawId) && rawId > 0) {
    return Math.trunc(rawId);
  }
  const str = typeof rawId === "string" ? rawId.trim() : "";
  if (!str) return 1;
  const direct = parsePositiveIntId(str);
  if (direct !== null) return direct;
  const tailMatch = /(\d+)$/.exec(str);
  if (tailMatch) {
    const tailNum = parsePositiveIntId(tailMatch[1]);
    if (tailNum !== null) return tailNum;
  }
  let hash = 0;
  for (let i = 0; i < str.length; i += 1) {
    hash = (hash * 31 + str.charCodeAt(i)) | 0;
  }
  return Math.abs(hash) || 1;
}

function deterministicEntityId(prefix: string, seed: string): string {
  const hash = createHash("sha1").update(seed.trim().toLowerCase()).digest("hex").slice(0, 16);
  return `${prefix}-${hash}`;
}

function extractImageString(val: unknown): string | null {
  if (typeof val === "string") {
    const trimmed = val.trim();
    return trimmed && !trimmed.startsWith("blob:") ? trimmed : null;
  }
  if (val && typeof val === "object" && !Array.isArray(val)) {
    const obj = val as Record<string, unknown>;
    const url = obj.large ?? obj.medium ?? obj.extraLarge ?? obj.url;
    if (typeof url === "string") {
      const trimmed = url.trim();
      return trimmed && !trimmed.startsWith("blob:") ? trimmed : null;
    }
  }
  return null;
}

function extractPersonName(val: unknown): { full: string; native: string | null } {
  if (typeof val === "string") {
    return { full: val.trim(), native: null };
  }
  if (val && typeof val === "object" && !Array.isArray(val)) {
    const obj = val as Record<string, unknown>;
    const full = String(obj.full ?? obj.userPreferred ?? obj.name ?? "").trim();
    const native =
      typeof obj.native === "string" && obj.native.trim() ? obj.native.trim() : null;
    return { full: full || native || "", native };
  }
  return { full: "", native: null };
}

function normalizeCharacterRoleForDb(rawRole: unknown): "main" | "supporting" | "background" {
  const norm = typeof rawRole === "string" ? rawRole.trim().toLowerCase() : "";
  if (norm === "main" || norm === "principal") return "main";
  if (norm === "background" || norm === "extra") return "background";
  return "supporting";
}

function normalizeCharacterRoleForDisplay(
  rawRole: unknown,
): "MAIN" | "SUPPORTING" | "BACKGROUND" {
  const dbRole = normalizeCharacterRoleForDb(rawRole);
  if (dbRole === "main") return "MAIN";
  if (dbRole === "background") return "BACKGROUND";
  return "SUPPORTING";
}

export function normalizeIncomingTagsField(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return [];
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of raw) {
    let name = "";
    if (typeof entry === "string") {
      name = entry.trim();
    } else if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      const obj = entry as Record<string, unknown>;
      if (obj.isMediaSpoiler === true) continue;
      if (typeof obj.name === "string") {
        name = obj.name.trim();
      }
    }
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(name.slice(0, 128));
  }
  return out;
}

export function normalizeIncomingNamedEntitiesField(
  raw: unknown,
): Array<{ id?: string; name: string; isMain?: boolean }> | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return [];
  let list: unknown[] | null = null;
  if (Array.isArray(raw)) {
    list = raw;
  } else if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    if (Array.isArray(obj.nodes)) {
      list = obj.nodes;
    } else if (Array.isArray(obj.edges)) {
      list = obj.edges.map((e) =>
        e && typeof e === "object" && "node" in (e as Record<string, unknown>)
          ? {
              ...(e as Record<string, unknown>),
              ...((e as { node?: Record<string, unknown> }).node ?? {}),
            }
          : e,
      );
    }
  }
  if (!list) return undefined;
  const seen = new Set<string>();
  const out: Array<{ id?: string; name: string; isMain?: boolean }> = [];
  for (const entry of list) {
    let name = "";
    let id: string | undefined;
    let isMain: boolean | undefined;
    if (typeof entry === "string") {
      name = entry.trim();
    } else if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      const obj = entry as Record<string, unknown>;
      if (typeof obj.name === "string") {
        name = obj.name.trim();
      }
      if (obj.id !== undefined && obj.id !== null && String(obj.id).trim()) {
        id = String(obj.id).trim();
      }
      if (typeof obj.isMain === "boolean") {
        isMain = obj.isMain;
      }
    }
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      ...(id ? { id } : {}),
      name: name.slice(0, 255),
      ...(isMain !== undefined ? { isMain } : {}),
    });
  }
  return out;
}

export function normalizeIncomingCharactersField(raw: unknown): unknown[] | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return [];
  let edgesOrItems: unknown[] | null = null;
  if (Array.isArray(raw)) {
    edgesOrItems = raw;
  } else if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    if (Array.isArray(obj.edges)) {
      edgesOrItems = obj.edges;
    } else if (Array.isArray(obj.nodes)) {
      edgesOrItems = obj.nodes;
    }
  }
  if (!edgesOrItems) return undefined;

  const out: Array<{
    id?: string | number | null;
    name: { full: string; native?: string | null };
    image?: string | null;
    role: string;
    voiceActors: Array<{
      id?: string | number | null;
      name: { full: string; native?: string | null };
      image?: string | null;
      language: string | null;
    }>;
  }> = [];

  for (const item of edgesOrItems) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rawObj = item as Record<string, unknown>;
    const nodeObj =
      rawObj.node && typeof rawObj.node === "object" && !Array.isArray(rawObj.node)
        ? (rawObj.node as Record<string, unknown>)
        : rawObj;
    const parsedName = extractPersonName(nodeObj.name);
    if (!parsedName.full) continue;

    const rawVas = Array.isArray(rawObj.voiceActors)
      ? rawObj.voiceActors
      : Array.isArray(rawObj.voiceActorRoles)
        ? rawObj.voiceActorRoles
        : Array.isArray(nodeObj.voiceActors)
          ? nodeObj.voiceActors
          : [];

    const voiceActors: Array<{
      id?: string | number | null;
      name: { full: string; native?: string | null };
      image?: string | null;
      language: string | null;
    }> = [];

    for (const rawVa of rawVas) {
      if (!rawVa || typeof rawVa !== "object" || Array.isArray(rawVa)) continue;
      const vaRecord = rawVa as Record<string, unknown>;
      const vaNode =
        vaRecord.voiceActor &&
        typeof vaRecord.voiceActor === "object" &&
        !Array.isArray(vaRecord.voiceActor)
          ? (vaRecord.voiceActor as Record<string, unknown>)
          : vaRecord;
      const vaName = extractPersonName(vaNode.name);
      if (!vaName.full) continue;
      const language =
        typeof vaNode.languageV2 === "string" && vaNode.languageV2.trim()
          ? vaNode.languageV2.trim()
          : typeof vaNode.language === "string" && vaNode.language.trim()
            ? vaNode.language.trim()
            : typeof vaRecord.language === "string" && vaRecord.language.trim()
              ? vaRecord.language.trim()
              : "Japanese";
      voiceActors.push({
        id:
          vaNode.id !== undefined && vaNode.id !== null
            ? (vaNode.id as string | number)
            : null,
        name: {
          full: vaName.full.slice(0, 255),
          ...(vaName.native ? { native: vaName.native.slice(0, 255) } : {}),
        },
        image: extractImageString(vaNode.image),
        language: language.slice(0, 64),
      });
    }

    out.push({
      id:
        nodeObj.id !== undefined && nodeObj.id !== null
          ? (nodeObj.id as string | number)
          : null,
      name: {
        full: parsedName.full.slice(0, 255),
        ...(parsedName.native ? { native: parsedName.native.slice(0, 255) } : {}),
      },
      image: extractImageString(nodeObj.image),
      role: normalizeCharacterRoleForDisplay(rawObj.role ?? nodeObj.role),
      voiceActors,
    });
  }

  return out;
}

export function normalizeIncomingStaffField(raw: unknown): unknown[] | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return [];
  let edgesOrItems: unknown[] | null = null;
  if (Array.isArray(raw)) {
    edgesOrItems = raw;
  } else if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    if (Array.isArray(obj.edges)) {
      edgesOrItems = obj.edges;
    } else if (Array.isArray(obj.nodes)) {
      edgesOrItems = obj.nodes;
    }
  }
  if (!edgesOrItems) return undefined;

  const out: Array<{
    id?: string | number | null;
    name: string;
    role: string;
    image?: string | null;
  }> = [];

  for (const item of edgesOrItems) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rawObj = item as Record<string, unknown>;
    const nodeObj =
      rawObj.node && typeof rawObj.node === "object" && !Array.isArray(rawObj.node)
        ? (rawObj.node as Record<string, unknown>)
        : rawObj;
    const parsedName = extractPersonName(nodeObj.name);
    if (!parsedName.full) continue;
    const roleRaw =
      typeof rawObj.role === "string" && rawObj.role.trim()
        ? rawObj.role.trim()
        : typeof nodeObj.role === "string" && nodeObj.role.trim()
          ? nodeObj.role.trim()
          : "Equipe técnica";

    out.push({
      id:
        nodeObj.id !== undefined && nodeObj.id !== null
          ? (nodeObj.id as string | number)
          : null,
      name: parsedName.full.slice(0, 255),
      role: roleRaw.slice(0, 160),
      image: extractImageString(nodeObj.image),
    });
  }

  return out;
}

async function runWithOptionalSavepoint<T>(
  tx: Sql,
  savepointName: string,
  fn: () => Promise<T>,
  fallback: T,
): Promise<T> {
  const safeSp = savepointName.replace(/[^a-zA-Z0-9_]/g, "_");
  let savepointCreated = false;
  try {
    await tx.query(`SAVEPOINT "${safeSp}";`);
    savepointCreated = true;
    const res = await fn();
    await tx.query(`RELEASE SAVEPOINT "${safeSp}";`);
    return res;
  } catch (err: unknown) {
    if (savepointCreated) {
      await tx.query(`ROLLBACK TO SAVEPOINT "${safeSp}";`).catch(() => {});
      await tx.query(`RELEASE SAVEPOINT "${safeSp}";`).catch(() => {});
    }
    const pgCode = (err as { code?: string } | null)?.code;
    if (pgCode === "42703" || pgCode === "42P01" || pgCode === "25P01") {
      return fallback;
    }
    throw err;
  }
}

async function resolveOrCreateStudioId(tx: Sql, studioName: string, rawId?: string | number | null): Promise<string> {
  const cleanName = studioName.trim();
  const existing = await tx.query<{ id: string }>(
    `SELECT "id" FROM "catalog_studio" WHERE LOWER(TRIM("name")) = LOWER(TRIM($1)) LIMIT 1;`,
    [cleanName],
  );
  if (existing[0]?.id) {
    return existing[0].id;
  }
  const preferredId =
    rawId !== undefined && rawId !== null && String(rawId).trim()
      ? String(rawId).trim().slice(0, 128)
      : deterministicEntityId("studio", cleanName);
  const conflictIdCheck = await tx.query<{ id: string }>(
    `SELECT "id" FROM "catalog_studio" WHERE "id" = $1 LIMIT 1;`,
    [preferredId],
  );
  const candidateId = conflictIdCheck[0]?.id
    ? deterministicEntityId("studio", `${cleanName}:${Date.now()}`)
    : preferredId;
  const inserted = await tx.query<{ id: string }>(
    `INSERT INTO "catalog_studio" ("id", "name", "createdAt", "updatedAt")
     VALUES ($1, $2, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
     ON CONFLICT ("name") DO UPDATE
       SET "updatedAt" = CURRENT_TIMESTAMP
     RETURNING "id";`,
    [candidateId, cleanName],
  );
  return inserted[0]?.id ?? candidateId;
}

async function resolveOrCreateCompanyId(tx: Sql, companyName: string, rawId?: string | number | null): Promise<string> {
  const cleanName = companyName.trim();
  const existing = await tx.query<{ id: string }>(
    `SELECT "id" FROM "catalog_company" WHERE LOWER(TRIM("name")) = LOWER(TRIM($1)) LIMIT 1;`,
    [cleanName],
  );
  if (existing[0]?.id) {
    return existing[0].id;
  }
  const preferredId =
    rawId !== undefined && rawId !== null && String(rawId).trim()
      ? String(rawId).trim().slice(0, 128)
      : deterministicEntityId("company", cleanName);
  const conflictIdCheck = await tx.query<{ id: string }>(
    `SELECT "id" FROM "catalog_company" WHERE "id" = $1 LIMIT 1;`,
    [preferredId],
  );
  const candidateId = conflictIdCheck[0]?.id
    ? deterministicEntityId("company", `${cleanName}:${Date.now()}`)
    : preferredId;
  const inserted = await tx.query<{ id: string }>(
    `INSERT INTO "catalog_company" ("id", "name", "createdAt", "updatedAt")
     VALUES ($1, $2, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
     ON CONFLICT ("name") DO UPDATE
       SET "updatedAt" = CURRENT_TIMESTAMP
     RETURNING "id";`,
    [candidateId, cleanName],
  );
  return inserted[0]?.id ?? candidateId;
}

async function resolveOrCreateCharacterId(
  tx: Sql,
  charInput: {
    rawId?: string | number | null;
    name: string;
    nativeName: string | null;
    imageUrl: string | null;
  },
): Promise<string> {
  const explicitId =
    charInput.rawId !== undefined && charInput.rawId !== null && String(charInput.rawId).trim()
      ? String(charInput.rawId).trim().slice(0, 128)
      : null;

  if (explicitId) {
    await tx.query(
      `INSERT INTO "catalog_character" ("id", "name", "nativeName", "imageUrl", "createdAt", "updatedAt")
       VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       ON CONFLICT ("id") DO UPDATE
       SET
         "name" = COALESCE(NULLIF(EXCLUDED."name", ''), "catalog_character"."name"),
         "nativeName" = COALESCE(EXCLUDED."nativeName", "catalog_character"."nativeName"),
         "imageUrl" = COALESCE(EXCLUDED."imageUrl", "catalog_character"."imageUrl"),
         "updatedAt" = CURRENT_TIMESTAMP;`,
      [explicitId, charInput.name, charInput.nativeName, charInput.imageUrl],
    );
    return explicitId;
  }

  const existingByName = await tx.query<{ id: string }>(
    `SELECT "id" FROM "catalog_character" WHERE LOWER(TRIM("name")) = LOWER(TRIM($1)) LIMIT 1;`,
    [charInput.name],
  );
  const resolvedId =
    existingByName[0]?.id ??
    deterministicEntityId("char", `${charInput.name}|${charInput.nativeName ?? ""}`);
  await tx.query(
    `INSERT INTO "catalog_character" ("id", "name", "nativeName", "imageUrl", "createdAt", "updatedAt")
     VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
     ON CONFLICT ("id") DO UPDATE
     SET
       "name" = COALESCE(NULLIF(EXCLUDED."name", ''), "catalog_character"."name"),
       "nativeName" = COALESCE(EXCLUDED."nativeName", "catalog_character"."nativeName"),
       "imageUrl" = COALESCE(EXCLUDED."imageUrl", "catalog_character"."imageUrl"),
       "updatedAt" = CURRENT_TIMESTAMP;`,
    [resolvedId, charInput.name, charInput.nativeName, charInput.imageUrl],
  );
  return resolvedId;
}

async function resolveOrCreatePersonId(
  tx: Sql,
  personInput: {
    rawId?: string | number | null;
    name: string;
    nativeName?: string | null;
    imageUrl?: string | null;
  },
): Promise<string> {
  const explicitId =
    personInput.rawId !== undefined &&
    personInput.rawId !== null &&
    String(personInput.rawId).trim()
      ? String(personInput.rawId).trim().slice(0, 128)
      : null;

  if (explicitId) {
    await tx.query(
      `INSERT INTO "catalog_person" ("id", "name", "nativeName", "imageUrl", "createdAt", "updatedAt")
       VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       ON CONFLICT ("id") DO UPDATE
       SET
         "name" = COALESCE(NULLIF(EXCLUDED."name", ''), "catalog_person"."name"),
         "nativeName" = COALESCE(EXCLUDED."nativeName", "catalog_person"."nativeName"),
         "imageUrl" = COALESCE(EXCLUDED."imageUrl", "catalog_person"."imageUrl"),
         "updatedAt" = CURRENT_TIMESTAMP;`,
      [
        explicitId,
        personInput.name,
        personInput.nativeName ?? null,
        personInput.imageUrl ?? null,
      ],
    );
    return explicitId;
  }

  const existingByName = await tx.query<{ id: string }>(
    `SELECT "id" FROM "catalog_person" WHERE LOWER(TRIM("name")) = LOWER(TRIM($1)) LIMIT 1;`,
    [personInput.name],
  );
  const resolvedId =
    existingByName[0]?.id ??
    deterministicEntityId("person", `${personInput.name}|${personInput.nativeName ?? ""}`);
  await tx.query(
    `INSERT INTO "catalog_person" ("id", "name", "nativeName", "imageUrl", "createdAt", "updatedAt")
     VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
     ON CONFLICT ("id") DO UPDATE
     SET
       "name" = COALESCE(NULLIF(EXCLUDED."name", ''), "catalog_person"."name"),
       "nativeName" = COALESCE(EXCLUDED."nativeName", "catalog_person"."nativeName"),
       "imageUrl" = COALESCE(EXCLUDED."imageUrl", "catalog_person"."imageUrl"),
       "updatedAt" = CURRENT_TIMESTAMP;`,
    [
      resolvedId,
      personInput.name,
      personInput.nativeName ?? null,
      personInput.imageUrl ?? null,
    ],
  );
  return resolvedId;
}

/**
 * Persiste tags e relacionamentos de catálogo (`catalog_studio`, `catalog_company`,
 * `catalog_character`, `catalog_person`, `anime_studio`, `anime_company`,
 * `anime_character`, `character_voice_actor`, `anime_staff`) de forma idempotente.
 * Somente domínios explicitamente definidos (`!== undefined`) no input são atualizados.
 */
export async function persistAnimeMetadataRelations(
  tx: Sql,
  canonicalAnimeId: string,
  input: PersistAnimeMetadataInput,
): Promise<{ updated: boolean }> {
  const animeId = canonicalAnimeId.trim();
  if (!animeId) return { updated: false };

  let anyUpdated = false;

  if (input.tags !== undefined) {
    const normalizedTags = normalizeIncomingTagsField(input.tags) ?? [];
    const wroteTags = await runWithOptionalSavepoint(
      tx,
      "hikari_meta_tags",
      async () => {
        await tx.query(
          `UPDATE "catalog_anime" SET "tags" = $1::text[] WHERE "id" = $2;`,
          [normalizedTags, animeId],
        );
        return true;
      },
      false,
    );
    if (wroteTags) anyUpdated = true;
  }

  if (input.studios !== undefined) {
    const normalizedStudios = normalizeIncomingNamedEntitiesField(input.studios) ?? [];
    const wroteStudios = await runWithOptionalSavepoint(
      tx,
      "hikari_meta_studios",
      async () => {
        await tx.query(`DELETE FROM "anime_studio" WHERE "animeId" = $1;`, [animeId]);
        for (const st of normalizedStudios) {
          const studioId = await resolveOrCreateStudioId(tx, st.name, st.id);
          await tx.query(
            `INSERT INTO "anime_studio" ("animeId", "studioId", "isMain", "createdAt")
             VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
             ON CONFLICT ("animeId", "studioId") DO UPDATE
             SET "isMain" = EXCLUDED."isMain";`,
            [animeId, studioId, st.isMain ?? true],
          );
        }
        return true;
      },
      false,
    );
    if (wroteStudios) anyUpdated = true;
  }

  if (input.producers !== undefined || input.licensors !== undefined) {
    const normalizedProducers =
      input.producers !== undefined
        ? (normalizeIncomingNamedEntitiesField(input.producers) ?? [])
        : undefined;
    const normalizedLicensors =
      input.licensors !== undefined
        ? (normalizeIncomingNamedEntitiesField(input.licensors) ?? [])
        : undefined;

    const wroteCompanies = await runWithOptionalSavepoint(
      tx,
      "hikari_meta_companies",
      async () => {
        if (normalizedProducers !== undefined) {
          await tx.query(
            `DELETE FROM "anime_company" WHERE "animeId" = $1 AND "role" = 'producer';`,
            [animeId],
          );
          for (const pr of normalizedProducers) {
            const companyId = await resolveOrCreateCompanyId(tx, pr.name, pr.id);
            await tx.query(
              `INSERT INTO "anime_company" ("animeId", "companyId", "role", "createdAt")
               VALUES ($1, $2, 'producer', CURRENT_TIMESTAMP)
               ON CONFLICT ("animeId", "companyId", "role") DO NOTHING;`,
              [animeId, companyId],
            );
          }
        }
        if (normalizedLicensors !== undefined) {
          await tx.query(
            `DELETE FROM "anime_company" WHERE "animeId" = $1 AND "role" = 'licensor';`,
            [animeId],
          );
          for (const lic of normalizedLicensors) {
            const companyId = await resolveOrCreateCompanyId(tx, lic.name, lic.id);
            await tx.query(
              `INSERT INTO "anime_company" ("animeId", "companyId", "role", "createdAt")
               VALUES ($1, $2, 'licensor', CURRENT_TIMESTAMP)
               ON CONFLICT ("animeId", "companyId", "role") DO NOTHING;`,
              [animeId, companyId],
            );
          }
        }
        return true;
      },
      false,
    );
    if (wroteCompanies) anyUpdated = true;
  }

  if (input.characters !== undefined) {
    const normalizedCharacters = normalizeIncomingCharactersField(input.characters) ?? [];
    const wroteCharacters = await runWithOptionalSavepoint(
      tx,
      "hikari_meta_chars",
      async () => {
        await tx.query(`DELETE FROM "character_voice_actor" WHERE "animeId" = $1;`, [animeId]);
        await tx.query(`DELETE FROM "anime_character" WHERE "animeId" = $1;`, [animeId]);
        for (const entry of normalizedCharacters as Array<{
          id?: string | number | null;
          name: { full: string; native?: string | null };
          image?: string | null;
          role: string;
          voiceActors: Array<{
            id?: string | number | null;
            name: { full: string; native?: string | null };
            image?: string | null;
            language: string | null;
          }>;
        }>) {
          const charId = await resolveOrCreateCharacterId(tx, {
            rawId: entry.id,
            name: entry.name.full,
            nativeName: entry.name.native ?? null,
            imageUrl: entry.image ?? null,
          });
          const dbRole = normalizeCharacterRoleForDb(entry.role);
          await tx.query(
            `INSERT INTO "anime_character" ("animeId", "characterId", "role", "createdAt")
             VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
             ON CONFLICT ("animeId", "characterId") DO UPDATE
             SET "role" = EXCLUDED."role";`,
            [animeId, charId, dbRole],
          );

          for (const va of entry.voiceActors ?? []) {
            const personId = await resolveOrCreatePersonId(tx, {
              rawId: va.id,
              name: va.name.full,
              nativeName: va.name.native ?? null,
              imageUrl: va.image ?? null,
            });
            const lang = va.language?.trim() || "Japanese";
            await tx.query(
              `INSERT INTO "character_voice_actor" ("animeId", "characterId", "personId", "language", "createdAt")
               VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP)
               ON CONFLICT ("animeId", "characterId", "personId", "language") DO NOTHING;`,
              [animeId, charId, personId, lang],
            );
          }
        }
        return true;
      },
      false,
    );
    if (wroteCharacters) anyUpdated = true;
  }

  if (input.staff !== undefined) {
    const normalizedStaff = normalizeIncomingStaffField(input.staff) ?? [];
    const wroteStaff = await runWithOptionalSavepoint(
      tx,
      "hikari_meta_staff",
      async () => {
        await tx.query(`DELETE FROM "anime_staff" WHERE "animeId" = $1;`, [animeId]);
        for (const entry of normalizedStaff as Array<{
          id?: string | number | null;
          name: string;
          role: string;
          image?: string | null;
        }>) {
          const personId = await resolveOrCreatePersonId(tx, {
            rawId: entry.id,
            name: entry.name,
            imageUrl: entry.image ?? null,
          });
          const role = entry.role.trim() || "Equipe técnica";
          await tx.query(
            `INSERT INTO "anime_staff" ("animeId", "personId", "role", "createdAt")
             VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
             ON CONFLICT ("animeId", "personId", "role") DO NOTHING;`,
            [animeId, personId, role],
          );
        }
        return true;
      },
      false,
    );
    if (wroteStaff) anyUpdated = true;
  }

  if (anyUpdated) {
    await tx.query(
      `UPDATE "catalog_anime" SET "updatedAt" = CURRENT_TIMESTAMP WHERE "id" = $1;`,
      [animeId],
    );
  }

  return { updated: anyUpdated };
}

export function serializeRelatedEntities(
  entities: SerializedRelatedEntities | null | undefined,
): string {
  if (!entities) return "{}";
  const studios = [...(entities.studios ?? [])]
    .filter((s) => s.name?.trim())
    .map((s) => ({
      ...(s.id ? { id: String(s.id).trim() } : {}),
      name: s.name.trim(),
      isMain: s.isMain !== false,
    }))
    .sort((a, b) => Number(b.isMain) - Number(a.isMain) || a.name.localeCompare(b.name));

  const producers = [...(entities.producers ?? [])]
    .filter((c) => c.name?.trim())
    .map((c) => ({ ...(c.id ? { id: String(c.id).trim() } : {}), name: c.name.trim() }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const licensors = [...(entities.licensors ?? [])]
    .filter((c) => c.name?.trim())
    .map((c) => ({ ...(c.id ? { id: String(c.id).trim() } : {}), name: c.name.trim() }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const roleWeight = (role?: string) =>
    role === "MAIN" ? 0 : role === "SUPPORTING" ? 1 : 2;

  const characters = [...(entities.characters ?? [])]
    .filter((c) => c.name?.trim())
    .map((c) => ({
      id: String(c.id).trim(),
      numericId: toNumericEntityId(c.id),
      name: c.name.trim(),
      ...(c.nativeName ? { nativeName: c.nativeName.trim() } : {}),
      ...(c.image ? { image: c.image.trim() } : {}),
      role: normalizeCharacterRoleForDisplay(c.role),
      voiceActors: [...(c.voiceActors ?? [])]
        .filter((va) => va.name?.trim())
        .map((va) => ({
          id: String(va.id).trim(),
          numericId: toNumericEntityId(va.id),
          name: va.name.trim(),
          ...(va.nativeName ? { nativeName: va.nativeName.trim() } : {}),
          ...(va.image ? { image: va.image.trim() } : {}),
          language: va.language?.trim() || null,
        }))
        .sort(
          (a, b) =>
            (a.language ?? "").localeCompare(b.language ?? "") ||
            a.name.localeCompare(b.name),
        ),
    }))
    .sort(
      (a, b) =>
        roleWeight(a.role) - roleWeight(b.role) || a.name.localeCompare(b.name),
    );

  const staff = [...(entities.staff ?? [])]
    .filter((s) => s.name?.trim())
    .map((s) => ({
      id: String(s.id).trim(),
      numericId: toNumericEntityId(s.id),
      name: s.name.trim(),
      role: s.role?.trim() || "Equipe técnica",
      ...(s.image ? { image: s.image.trim() } : {}),
    }))
    .sort((a, b) => a.role.localeCompare(b.role) || a.name.localeCompare(b.name));

  const compact: SerializedRelatedEntities = {
    ...(studios.length > 0 ? { studios } : {}),
    ...(producers.length > 0 ? { producers } : {}),
    ...(licensors.length > 0 ? { licensors } : {}),
    ...(characters.length > 0 ? { characters } : {}),
    ...(staff.length > 0 ? { staff } : {}),
  };

  return Object.keys(compact).length === 0 ? "{}" : JSON.stringify(compact);
}

export function parseSerializedRelatedEntities(raw: unknown): SerializedRelatedEntities {
  if (!raw) return {};
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed || trimmed === "{}") return {};
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return {};
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {};
  }
  return parsed as SerializedRelatedEntities;
}

export function mapSerializedRelatedEntitiesToAnimeFields(raw: unknown): {
  studios: string[];
  producers: string[];
  licensors: string[];
  characters: AnimeCharacter[];
  staff: AnimeStaff[];
} {
  const parsed = parseSerializedRelatedEntities(raw);
  return {
    studios: (parsed.studios ?? []).map((s) => s.name).filter(Boolean),
    producers: (parsed.producers ?? []).map((c) => c.name).filter(Boolean),
    licensors: (parsed.licensors ?? []).map((c) => c.name).filter(Boolean),
    characters: (parsed.characters ?? []).map((c) => ({
      id: c.numericId ?? toNumericEntityId(c.id),
      name: {
        full: c.name,
        ...(c.nativeName ? { native: c.nativeName } : {}),
      },
      ...(c.image ? { image: c.image } : {}),
      role: c.role ?? "SUPPORTING",
      voiceActors: (c.voiceActors ?? []).map((va) => ({
        id: va.numericId ?? toNumericEntityId(va.id),
        name: {
          full: va.name,
          ...(va.nativeName ? { native: va.nativeName } : {}),
        },
        ...(va.image ? { image: va.image } : {}),
        language: va.language ?? null,
      })),
    })),
    staff: (parsed.staff ?? []).map((s) => ({
      id: s.numericId ?? toNumericEntityId(s.id),
      name: s.name,
      role: s.role,
      ...(s.image ? { image: s.image } : {}),
    })),
  };
}

export async function fetchBatchAnimeMetadataForSync(
  sql: Sql,
  animeIds: string[],
): Promise<{
  tagsByAnimeId: Map<string, string[]>;
  relatedEntitiesByAnimeId: Map<string, SerializedRelatedEntities>;
  relatedEntitiesJsonByAnimeId: Map<string, string>;
}> {
  const tagsByAnimeId = new Map<string, string[]>();
  const relatedEntitiesByAnimeId = new Map<string, SerializedRelatedEntities>();
  const relatedEntitiesJsonByAnimeId = new Map<string, string>();

  const uniqueIds = Array.from(
    new Set(animeIds.map((id) => id.trim()).filter(Boolean)),
  );
  if (uniqueIds.length === 0) {
    return {
      tagsByAnimeId,
      relatedEntitiesByAnimeId,
      relatedEntitiesJsonByAnimeId,
    };
  }

  const isMissingRelationOrColumnError = (err: unknown): boolean => {
    if (!err || typeof err !== "object") return false;
    const rec = err as { code?: unknown; message?: unknown };
    const code = typeof rec.code === "string" ? rec.code : "";
    if (code === "42P01" || code === "42703") return true;
    const msg = typeof rec.message === "string" ? rec.message : String(err);
    return (
      /relation .* does not exist/i.test(msg) ||
      /column .* does not exist/i.test(msg) ||
      /no such (?:table|column)/i.test(msg)
    );
  };

  const safeQuery = async <T = Record<string, unknown>>(
    text: string,
    params: unknown[],
  ): Promise<T[]> => {
    try {
      const rows = await sql.query<T>(text, params);
      return Array.isArray(rows) ? rows : [];
    } catch (err) {
      if (isMissingRelationOrColumnError(err)) {
        return [];
      }
      throw err;
    }
  };

  const [tagRows, studioRows, companyRows, charRows, vaRows, staffRows] =
    await Promise.all([
      safeQuery<{ id: string; tags: string[] | null }>(
        `SELECT "id", "tags" FROM "catalog_anime" WHERE "id" = ANY($1::text[]);`,
        [uniqueIds],
      ),
      safeQuery<{ animeId: string; studioId: string; name: string; isMain: boolean }>(
        `SELECT as1."animeId", as1."studioId", cs."name", as1."isMain"
         FROM "anime_studio" as1
         INNER JOIN "catalog_studio" cs ON cs."id" = as1."studioId"
         WHERE as1."animeId" = ANY($1::text[])
         ORDER BY as1."isMain" DESC, cs."name" ASC;`,
        [uniqueIds],
      ),
      safeQuery<{ animeId: string; companyId: string; name: string; role: string }>(
        `SELECT ac."animeId", ac."companyId", cc."name", ac."role"
         FROM "anime_company" ac
         INNER JOIN "catalog_company" cc ON cc."id" = ac."companyId"
         WHERE ac."animeId" = ANY($1::text[])
         ORDER BY cc."name" ASC;`,
        [uniqueIds],
      ),
      safeQuery<{
        animeId: string;
        characterId: string;
        role: string;
        name: string;
        nativeName: string | null;
        imageUrl: string | null;
      }>(
        `SELECT ac."animeId", ac."characterId", ac."role", ch."name", ch."nativeName", ch."imageUrl"
         FROM "anime_character" ac
         INNER JOIN "catalog_character" ch ON ch."id" = ac."characterId"
         WHERE ac."animeId" = ANY($1::text[]);`,
        [uniqueIds],
      ),
      safeQuery<{
        animeId: string;
        characterId: string;
        personId: string;
        language: string | null;
        name: string;
        nativeName: string | null;
        imageUrl: string | null;
      }>(
        `SELECT cva."animeId", cva."characterId", cva."personId", cva."language",
                cp."name", cp."nativeName", cp."imageUrl"
         FROM "character_voice_actor" cva
         INNER JOIN "catalog_person" cp ON cp."id" = cva."personId"
         WHERE cva."animeId" = ANY($1::text[]);`,
        [uniqueIds],
      ),
      safeQuery<{
        animeId: string;
        personId: string;
        role: string;
        name: string;
        imageUrl: string | null;
      }>(
        `SELECT ast."animeId", ast."personId", ast."role", cp."name", cp."imageUrl"
         FROM "anime_staff" ast
         INNER JOIN "catalog_person" cp ON cp."id" = ast."personId"
         WHERE ast."animeId" = ANY($1::text[]);`,
        [uniqueIds],
      ),
    ]);

  for (const r of tagRows) {
    if (!r.id) continue;
    tagsByAnimeId.set(
      r.id,
      Array.isArray(r.tags) ? r.tags.map((t) => String(t).trim()).filter(Boolean) : [],
    );
  }

  const studiosByAnime = new Map<string, SerializedRelatedStudio[]>();
  for (const r of studioRows) {
    const list = studiosByAnime.get(r.animeId) ?? [];
    list.push({ id: r.studioId, name: r.name, isMain: Boolean(r.isMain) });
    studiosByAnime.set(r.animeId, list);
  }

  const producersByAnime = new Map<string, SerializedRelatedCompany[]>();
  const licensorsByAnime = new Map<string, SerializedRelatedCompany[]>();
  for (const r of companyRows) {
    if (r.role === "licensor") {
      const list = licensorsByAnime.get(r.animeId) ?? [];
      list.push({ id: r.companyId, name: r.name });
      licensorsByAnime.set(r.animeId, list);
    } else {
      const list = producersByAnime.get(r.animeId) ?? [];
      list.push({ id: r.companyId, name: r.name });
      producersByAnime.set(r.animeId, list);
    }
  }

  const vasByAnimeChar = new Map<string, SerializedRelatedVoiceActor[]>();
  for (const r of vaRows) {
    const key = `${r.animeId}::${r.characterId}`;
    const list = vasByAnimeChar.get(key) ?? [];
    list.push({
      id: r.personId,
      numericId: toNumericEntityId(r.personId),
      name: r.name,
      ...(r.nativeName ? { nativeName: r.nativeName } : {}),
      ...(r.imageUrl ? { image: r.imageUrl } : {}),
      language: r.language?.trim() || null,
    });
    vasByAnimeChar.set(key, list);
  }

  const charsByAnime = new Map<string, SerializedRelatedCharacter[]>();
  for (const r of charRows) {
    const list = charsByAnime.get(r.animeId) ?? [];
    const vas = vasByAnimeChar.get(`${r.animeId}::${r.characterId}`) ?? [];
    list.push({
      id: r.characterId,
      numericId: toNumericEntityId(r.characterId),
      name: r.name,
      ...(r.nativeName ? { nativeName: r.nativeName } : {}),
      ...(r.imageUrl ? { image: r.imageUrl } : {}),
      role: normalizeCharacterRoleForDisplay(r.role),
      ...(vas.length > 0 ? { voiceActors: vas } : {}),
    });
    charsByAnime.set(r.animeId, list);
  }

  const staffByAnime = new Map<string, SerializedRelatedStaff[]>();
  for (const r of staffRows) {
    const list = staffByAnime.get(r.animeId) ?? [];
    list.push({
      id: r.personId,
      numericId: toNumericEntityId(r.personId),
      name: r.name,
      role: r.role,
      ...(r.imageUrl ? { image: r.imageUrl } : {}),
    });
    staffByAnime.set(r.animeId, list);
  }

  for (const animeId of uniqueIds) {
    const bundle: SerializedRelatedEntities = {
      studios: studiosByAnime.get(animeId) ?? [],
      producers: producersByAnime.get(animeId) ?? [],
      licensors: licensorsByAnime.get(animeId) ?? [],
      characters: charsByAnime.get(animeId) ?? [],
      staff: staffByAnime.get(animeId) ?? [],
    };
    relatedEntitiesByAnimeId.set(animeId, bundle);
    relatedEntitiesJsonByAnimeId.set(animeId, serializeRelatedEntities(bundle));
  }

  return {
    tagsByAnimeId,
    relatedEntitiesByAnimeId,
    relatedEntitiesJsonByAnimeId,
  };
}
