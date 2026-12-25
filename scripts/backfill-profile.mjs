#!/usr/bin/env node

/**
 * Hikari Principal — Script de Backfill Seguro e Idempotente de Perfis (CORE -> PROFILE).
 *
 * REGRAS DE SEGURANÇA:
 * - Lê exclusivamente `DATABASE_URL` (CORE) e `DATABASE_URL_PROFILE` (PROFILE), sem fallback.
 * - Verifica isolamento entre CORE e PROFILE antes de abrir transações.
 * - Transfere exclusivamente as 21 colunas do schema `migrations/profile/0001_profile_base.sql`.
 * - NUNCA transfere `role`, `profile_report`, favoritos (`user_favorite`), listas, tracking ou progresso.
 * - Preserva nulos, defaults, timestamps UTC com precisão de microssegundos, nicknames (com case original) e badges.
 * - Modo padrão: `--dry-run` (somente leitura em ambos os bancos). Escrita requer `--apply` explícito.
 * - Não sobrescreve registros divergentes já existentes no PROFILE; aborta com relatório detalhado e ROLLBACK.
 * - Nunca exibe connection strings, senhas ou tokens nos logs.
 */

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";

export const PROFILE_BACKFILL_LOCK_ID = "884192038474";
export const EXPECTED_PROFILE_MIGRATION = "0001_profile_base.sql";

export const PROFILE_COLUMNS = Object.freeze([
  "userId",
  "nick",
  "displayName",
  "bio",
  "favorites",
  "avatarUrl",
  "bannerUrl",
  "accountType",
  "allowFollowers",
  "privacyLists",
  "privacyFavorites",
  "privacyHistory",
  "privacyComments",
  "privacyFollowers",
  "isVerified",
  "verifiedBlue",
  "badgeH",
  "badgeAdmin",
  "badgeNexus",
  "createdAt",
  "updatedAt",
]);

export const NULLABLE_TEXT_COLUMNS = Object.freeze([
  "nick",
  "displayName",
  "bio",
  "favorites",
  "avatarUrl",
  "bannerUrl",
]);

export const PRIVACY_COLUMNS = Object.freeze([
  "privacyLists",
  "privacyFavorites",
  "privacyHistory",
  "privacyComments",
  "privacyFollowers",
]);

export const BOOLEAN_COLUMNS = Object.freeze([
  "allowFollowers",
  "isVerified",
  "verifiedBlue",
  "badgeH",
  "badgeAdmin",
  "badgeNexus",
]);

const VALID_ACCOUNT_TYPES = new Set(["public", "private"]);
const VALID_PRIVACY_VALUES = new Set(["public", "followers", "private"]);

const OID_TIMESTAMP = 1114;
const OID_TIMESTAMPTZ = 1184;

export class ProfileBackfillError extends Error {
  constructor(message, { report = null, cause = undefined } = {}) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = "ProfileBackfillError";
    this.report = report;
  }
}

export class ProfileBackfillConfigurationError extends Error {
  constructor(message) {
    super(message);
    this.name = "ProfileBackfillConfigurationError";
  }
}

export function sanitizeErrorMessage(raw, secretStrings = []) {
  if (!raw) return "Erro desconhecido";
  let message =
    typeof raw === "string"
      ? raw
      : raw instanceof Error
        ? raw.message || String(raw)
        : String(raw);

  for (const secret of secretStrings) {
    if (typeof secret === "string" && secret.trim().length > 0) {
      message = message.split(secret).join("[REDACTED_URL]");
      message = message.split(secret.trim()).join("[REDACTED_URL]");
    }
  }

  return message
    .replace(/(postgres(?:ql)?:\/\/)[^@\s/]+@/gi, "$1***@")
    .replace(/(postgres(?:ql)?:\/\/[^:\s/]+:)[^@\s]+(@)/gi, "$1***$2")
    .replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, "[REDACTED_POSTGRES_URL]")
    .replace(/(Bearer\s+)[a-zA-Z0-9_\-.]+/gi, "$1***")
    .replace(/(password\s*=\s*)[^\s;&'"]+/gi, "$1***")
    .replace(/(token\s*=\s*)[^\s;&'"]+/gi, "$1***")
    .slice(0, 600);
}

export function createTimestampPreservingPgTypes() {
  return {
    getTypeParser(oid, format = "text") {
      if (format === "text" && (oid === OID_TIMESTAMP || oid === OID_TIMESTAMPTZ)) {
        return (val) => val;
      }
      return pg.types.getTypeParser(oid, format);
    },
  };
}

function normalizeConnectionIdentity(rawUrl, label) {
  if (typeof rawUrl !== "string") {
    throw new ProfileBackfillConfigurationError(
      `BLOQUEIO: ${label} ausente ou inválida (esperado string não vazia).`,
    );
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new ProfileBackfillConfigurationError(
      `BLOQUEIO: ${label} está vazia ou contém apenas espaços.`,
    );
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ProfileBackfillConfigurationError(
      `BLOQUEIO: ${label} não é uma URL PostgreSQL válida.`,
    );
  }

  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new ProfileBackfillConfigurationError(
      `BLOQUEIO: ${label} deve usar protocolo postgres:// ou postgresql://.`,
    );
  }

  const host = parsed.hostname.toLowerCase();
  const port = parsed.port || "5432";
  const dbName = parsed.pathname.replace(/^\/+/, "") || "postgres";
  const endpointOption = parsed.searchParams.get("options") || "";

  return {
    trimmed,
    host,
    port,
    dbName,
    targetSignature: `${host}:${port}/${dbName}?options=${endpointOption}`,
  };
}

/**
 * Valida que DATABASE_URL (CORE) e DATABASE_URL_PROFILE (PROFILE) existem,
 * são URLs PostgreSQL válidas e não apontam para o mesmo banco.
 */
export function validateProfileBackfillConnections({ coreUrl, profileUrl }) {
  const core = normalizeConnectionIdentity(coreUrl, "DATABASE_URL (CORE)");
  const profile = normalizeConnectionIdentity(
    profileUrl,
    "DATABASE_URL_PROFILE (PROFILE)",
  );

  if (core.trimmed === profile.trimmed) {
    throw new ProfileBackfillConfigurationError(
      "BLOQUEIO DE ISOLAMENTO: DATABASE_URL (CORE) e DATABASE_URL_PROFILE (PROFILE) não podem ser idênticas.",
    );
  }

  if (core.targetSignature === profile.targetSignature) {
    throw new ProfileBackfillConfigurationError(
      "BLOQUEIO DE ISOLAMENTO: CORE e PROFILE apontam para o mesmo host, porta e banco de dados.",
    );
  }

  return {
    coreUrl: core.trimmed,
    profileUrl: profile.trimmed,
    core: { host: core.host, port: core.port, dbName: core.dbName },
    profile: { host: profile.host, port: profile.port, dbName: profile.dbName },
  };
}

/**
 * Normalização estrita de timestamp UTC com precisão integral de microssegundos.
 */
export function parseTimestampToUtcMicros(value, fieldLabel, { rejectDate = true } = {}) {
  if (value === null || value === undefined) {
    throw new ProfileBackfillError(
      `FALHA DE INTEGRIDADE: Timestamp obrigatório ausente em '${fieldLabel}'.`,
    );
  }

  if (value instanceof Date) {
    if (rejectDate) {
      throw new ProfileBackfillError(
        `FALHA DE INTEGRIDADE: Timestamp '${fieldLabel}' recebido como Date com possível perda de microssegundos.`,
      );
    }
    const ms = value.getTime();
    if (!Number.isFinite(ms)) {
      throw new ProfileBackfillError(
        `FALHA DE INTEGRIDADE: Date inválido em '${fieldLabel}'.`,
      );
    }
    return BigInt(ms) * 1000n;
  }

  if (typeof value !== "string") {
    throw new ProfileBackfillError(
      `FALHA DE INTEGRIDADE: Tipo de timestamp inválido em '${fieldLabel}'.`,
    );
  }

  const trimmed = value.trim();
  const match = trimmed.match(
    /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|z|[+-]\d{2}(?::?\d{2}(?::?\d{2})?)?)?$/,
  );
  if (!match) {
    throw new ProfileBackfillError(
      `FALHA DE INTEGRIDADE: Formato de timestamp inválido em '${fieldLabel}'.`,
    );
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const rawFrac = match[7] || "";
  const tzPart = match[8] || "";

  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    throw new ProfileBackfillError(
      `FALHA DE INTEGRIDADE: Componentes de data/hora inválidos em '${fieldLabel}'.`,
    );
  }

  const probe = new Date(Date.UTC(year, month - 1, day, hour, minute, second, 0));
  if (
    Number.isNaN(probe.getTime()) ||
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day ||
    probe.getUTCHours() !== hour ||
    probe.getUTCMinutes() !== minute ||
    probe.getUTCSeconds() !== second
  ) {
    throw new ProfileBackfillError(
      `FALHA DE INTEGRIDADE: Data inexistente em '${fieldLabel}'.`,
    );
  }

  if (rawFrac.length > 6 && !/^0+$/.test(rawFrac.slice(6))) {
    throw new ProfileBackfillError(
      `FALHA DE INTEGRIDADE: Precisão sub-microssegundo não suportada em '${fieldLabel}'.`,
    );
  }

  if (!tzPart) {
    throw new ProfileBackfillError(
      `FALHA DE INTEGRIDADE: Timestamp sem fuso horário explícito em '${fieldLabel}'.`,
    );
  }

  const micros = BigInt(rawFrac.slice(0, 6).padEnd(6, "0"));

  let offsetMicros = 0n;
  if (tzPart !== "Z" && tzPart !== "z") {
    const tzSign = tzPart[0] === "-" ? -1n : 1n;
    const tzDigits = tzPart.slice(1).replace(/:/g, "");
    const tzHours = Number(tzDigits.slice(0, 2));
    const tzMins = tzDigits.length >= 4 ? Number(tzDigits.slice(2, 4)) : 0;
    const tzSecs = tzDigits.length === 6 ? Number(tzDigits.slice(4, 6)) : 0;
    if (tzHours > 23 || tzMins > 59 || tzSecs > 59) {
      throw new ProfileBackfillError(
        `FALHA DE INTEGRIDADE: Fuso horário inválido em '${fieldLabel}'.`,
      );
    }
    offsetMicros =
      tzSign * (BigInt(tzHours) * 3600n + BigInt(tzMins) * 60n + BigInt(tzSecs)) * 1_000_000n;
  }

  const baseMs = BigInt(Date.UTC(year, month - 1, day, hour, minute, second, 0));
  return baseMs * 1_000n + micros - offsetMicros;
}

export function formatUtcMicrosIso(epochMicros) {
  const totalMs =
    epochMicros >= 0n ? epochMicros / 1000n : (epochMicros - 999n) / 1000n;
  const subMicros = Number(epochMicros - totalMs * 1000n);
  const d = new Date(Number(totalMs));
  if (Number.isNaN(d.getTime())) {
    throw new ProfileBackfillError(
      "FALHA DE INTEGRIDADE: Instante UTC fora do intervalo representável.",
    );
  }
  const isoMs = d.toISOString();
  const subStr = String(subMicros).padStart(3, "0");
  return `${isoMs.slice(0, -1)}${subStr}Z`;
}

/**
 * Valida a integridade de todos os 21 campos de um registro de `profile`
 * sem alterar valores válidos (preserva nulos, case de nick, defaults e badges).
 */
export function validateAndNormalizeProfileRecord(row, label = "source") {
  const errors = [];

  if (!row || typeof row !== "object" || Array.isArray(row)) {
    return { valid: false, errors: [`Registro ${label} inválido.`], record: null };
  }

  if (typeof row.userId !== "string" || row.userId.trim().length === 0) {
    errors.push("userId ausente ou vazio");
  } else if (row.userId !== row.userId.trim()) {
    errors.push("userId contém espaços nas extremidades");
  }

  for (const col of NULLABLE_TEXT_COLUMNS) {
    const val = row[col];
    if (val !== null && val !== undefined && typeof val !== "string") {
      errors.push(`${col} deve ser text ou null`);
    }
  }

  if (typeof row.accountType !== "string" || !VALID_ACCOUNT_TYPES.has(row.accountType)) {
    errors.push(`accountType inválido (${String(row.accountType)})`);
  }

  for (const col of PRIVACY_COLUMNS) {
    if (typeof row[col] !== "string" || !VALID_PRIVACY_VALUES.has(row[col])) {
      errors.push(`${col} inválido (${String(row[col])})`);
    }
  }

  for (const col of BOOLEAN_COLUMNS) {
    if (typeof row[col] !== "boolean") {
      errors.push(`${col} deve ser boolean (${String(row[col])})`);
    }
  }

  let createdAtIso = null;
  let updatedAtIso = null;

  try {
    createdAtIso = formatUtcMicrosIso(
      parseTimestampToUtcMicros(row.createdAt, `${label}.createdAt`, {
        rejectDate: true,
      }),
    );
  } catch (err) {
    errors.push(err instanceof Error ? err.message : "createdAt inválido");
  }

  try {
    updatedAtIso = formatUtcMicrosIso(
      parseTimestampToUtcMicros(row.updatedAt, `${label}.updatedAt`, {
        rejectDate: true,
      }),
    );
  } catch (err) {
    errors.push(err instanceof Error ? err.message : "updatedAt inválido");
  }

  if (errors.length > 0) {
    return { valid: false, errors, record: null };
  }

  return {
    valid: true,
    errors: [],
    record: {
      userId: row.userId,
      nick: row.nick ?? null,
      displayName: row.displayName ?? null,
      bio: row.bio ?? null,
      favorites: row.favorites ?? null,
      avatarUrl: row.avatarUrl ?? null,
      bannerUrl: row.bannerUrl ?? null,
      accountType: row.accountType,
      allowFollowers: row.allowFollowers,
      privacyLists: row.privacyLists,
      privacyFavorites: row.privacyFavorites,
      privacyHistory: row.privacyHistory,
      privacyComments: row.privacyComments,
      privacyFollowers: row.privacyFollowers,
      isVerified: row.isVerified,
      verifiedBlue: row.verifiedBlue,
      badgeH: row.badgeH,
      badgeAdmin: row.badgeAdmin,
      badgeNexus: row.badgeNexus,
      createdAt: createdAtIso,
      updatedAt: updatedAtIso,
    },
  };
}

/**
 * Compara integralmente dois registros normalizados nas 21 colunas.
 * Retorna a lista de nomes das colunas divergentes (vazia quando equivalentes).
 */
export function diffProfileRecords(src, dest) {
  const differingFields = [];

  if (src.userId !== dest.userId) differingFields.push("userId");

  for (const col of NULLABLE_TEXT_COLUMNS) {
    if ((src[col] ?? null) !== (dest[col] ?? null)) {
      differingFields.push(col);
    }
  }

  if (src.accountType !== dest.accountType) differingFields.push("accountType");

  for (const col of PRIVACY_COLUMNS) {
    if (src[col] !== dest[col]) differingFields.push(col);
  }

  for (const col of BOOLEAN_COLUMNS) {
    if (src[col] !== dest[col]) differingFields.push(col);
  }

  const srcCreated = parseTimestampToUtcMicros(src.createdAt, "src.createdAt", {
    rejectDate: true,
  });
  const destCreated = parseTimestampToUtcMicros(dest.createdAt, "dest.createdAt", {
    rejectDate: true,
  });
  if (srcCreated !== destCreated) differingFields.push("createdAt");

  const srcUpdated = parseTimestampToUtcMicros(src.updatedAt, "src.updatedAt", {
    rejectDate: true,
  });
  const destUpdated = parseTimestampToUtcMicros(dest.updatedAt, "dest.updatedAt", {
    rejectDate: true,
  });
  if (srcUpdated !== destUpdated) differingFields.push("updatedAt");

  return differingFields;
}

/**
 * Analisa registros de origem (CORE) e destino (PROFILE) e constrói o plano
 * de transferência + relatório completo de divergências.
 */
export function analyzeProfileTransferPlan({ sourceRows = [], destRows = [] } = {}) {
  const divergences = {
    duplicateSourceIds: [],
    invalidSourceRecords: [],
    invalidDestRecords: [],
    nickConflicts: [],
    divergentExistingRecords: [],
    extraDestUserIds: [],
  };

  const seenSourceIds = new Set();
  const normalizedSourceById = new Map();
  const normalizedSourceList = [];
  const sourceNickOwners = new Map(); // lower(nick) -> userId[]

  for (let idx = 0; idx < sourceRows.length; idx += 1) {
    const raw = sourceRows[idx];
    const check = validateAndNormalizeProfileRecord(raw, `core.profile[${idx}]`);

    if (!check.valid) {
      divergences.invalidSourceRecords.push({
        index: idx,
        userId: typeof raw?.userId === "string" ? raw.userId : null,
        errors: check.errors,
      });
      continue;
    }

    const rec = check.record;
    if (seenSourceIds.has(rec.userId)) {
      divergences.duplicateSourceIds.push(rec.userId);
      continue;
    }

    seenSourceIds.add(rec.userId);
    normalizedSourceById.set(rec.userId, rec);
    normalizedSourceList.push(rec);

    if (rec.nick !== null) {
      const lowerNick = rec.nick.toLowerCase();
      const owners = sourceNickOwners.get(lowerNick) ?? [];
      owners.push(rec.userId);
      sourceNickOwners.set(lowerNick, owners);
    }
  }

  for (const [lowerNick, owners] of sourceNickOwners.entries()) {
    if (owners.length > 1) {
      divergences.nickConflicts.push({
        type: "source_duplicate_nick",
        normalizedNick: lowerNick,
        userIds: owners,
      });
    }
  }

  const destById = new Map();
  const destNickOwner = new Map(); // lower(nick) -> userId

  for (let idx = 0; idx < destRows.length; idx += 1) {
    const raw = destRows[idx];
    const check = validateAndNormalizeProfileRecord(raw, `profile.profile[${idx}]`);
    if (!check.valid) {
      divergences.invalidDestRecords.push({
        index: idx,
        userId: typeof raw?.userId === "string" ? raw.userId : null,
        errors: check.errors,
      });
      continue;
    }
    const rec = check.record;
    destById.set(rec.userId, rec);
    if (rec.nick !== null) {
      destNickOwner.set(rec.nick.toLowerCase(), rec.userId);
    }

    if (!normalizedSourceById.has(rec.userId)) {
      divergences.extraDestUserIds.push(rec.userId);
    }
  }

  const toInsert = [];
  const alreadyPresentIds = [];

  for (const src of normalizedSourceList) {
    if (src.nick !== null) {
      const lowerNick = src.nick.toLowerCase();
      const existingOwner = destNickOwner.get(lowerNick);
      if (existingOwner && existingOwner !== src.userId) {
        divergences.nickConflicts.push({
          type: "target_nick_conflict",
          normalizedNick: lowerNick,
          sourceUserId: src.userId,
          targetUserId: existingOwner,
        });
      }
    }

    const existing = destById.get(src.userId);
    if (existing) {
      const differingFields = diffProfileRecords(src, existing);
      if (differingFields.length > 0) {
        divergences.divergentExistingRecords.push({
          userId: src.userId,
          differingFields,
        });
      } else {
        alreadyPresentIds.push(src.userId);
      }
      continue;
    }

    toInsert.push(src);
  }

  const hasDivergences =
    divergences.duplicateSourceIds.length > 0 ||
    divergences.invalidSourceRecords.length > 0 ||
    divergences.invalidDestRecords.length > 0 ||
    divergences.nickConflicts.length > 0 ||
    divergences.divergentExistingRecords.length > 0 ||
    divergences.extraDestUserIds.length > 0;

  return {
    hasDivergences,
    counts: {
      sourceCount: sourceRows.length,
      destCountBefore: destRows.length,
      validSourceCount: normalizedSourceList.length,
      transferableCount: toInsert.length,
      alreadyPresentCount: alreadyPresentIds.length,
    },
    toInsert,
    alreadyPresentIds,
    normalizedSourceById,
    divergences,
  };
}

function sqlUtcMicrosExpr(schemaMap, columnName) {
  const dataType = schemaMap?.get(columnName);
  if (dataType === "timestamp without time zone") {
    return `to_char("${columnName}", 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "${columnName}"`;
  }
  return `to_char("${columnName}" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "${columnName}"`;
}

function buildProfileSelectSql(schemaMap) {
  const selectCols = PROFILE_COLUMNS.map((col) => {
    if (col === "createdAt" || col === "updatedAt") {
      return sqlUtcMicrosExpr(schemaMap, col);
    }
    return `"${col}"`;
  });
  return `SELECT ${selectCols.join(", ")} FROM "profile" ORDER BY "userId" ASC;`;
}

async function inspectProfileSchema(client, targetLabel, { forbidRoleColumn = false } = {}) {
  const tableRes = await client.query(
    `SELECT table_name
     FROM information_schema.tables
     WHERE table_schema = 'public'
       AND table_name = 'profile';`,
  );
  if ((tableRes.rows?.length ?? 0) === 0) {
    throw new ProfileBackfillError(
      `FALHA DE SCHEMA (${targetLabel}): Tabela "profile" não existe no banco ${targetLabel}.`,
    );
  }

  const colsRes = await client.query(
    `SELECT column_name, data_type
     FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name = 'profile';`,
  );

  const schemaMap = new Map();
  for (const r of colsRes.rows || []) {
    schemaMap.set(r.column_name, String(r.data_type || "").toLowerCase());
  }

  for (const expectedCol of PROFILE_COLUMNS) {
    if (!schemaMap.has(expectedCol)) {
      throw new ProfileBackfillError(
        `FALHA DE SCHEMA (${targetLabel}): Coluna obrigatória "${expectedCol}" ausente em "profile".`,
      );
    }
  }

  for (const tsCol of ["createdAt", "updatedAt"]) {
    const dt = schemaMap.get(tsCol);
    if (dt !== "timestamp with time zone" && dt !== "timestamp without time zone") {
      throw new ProfileBackfillError(
        `FALHA DE SCHEMA (${targetLabel}): Tipo inválido na coluna "${tsCol}": "${dt}".`,
      );
    }
  }

  if (forbidRoleColumn && schemaMap.has("role")) {
    throw new ProfileBackfillError(
      `FALHA DE ISOLAMENTO (${targetLabel}): Coluna "role" não deve existir no banco PROFILE.`,
    );
  }

  return schemaMap;
}

async function verifyProfileMigrationsApplied(client) {
  const regRes = await client.query(
    `SELECT to_regclass('_profile_migrations') AS table_name;`,
  );
  if (!regRes.rows?.[0]?.table_name) {
    throw new ProfileBackfillError(
      'FALHA DE SCHEMA (PROFILE): Tabela "_profile_migrations" não encontrada. Execute a migration 0001 antes do backfill.',
    );
  }

  const migRes = await client.query(
    `SELECT name FROM "_profile_migrations" ORDER BY name;`,
  );
  const applied = (migRes.rows || []).map((r) => r.name);
  if (!applied.includes(EXPECTED_PROFILE_MIGRATION)) {
    throw new ProfileBackfillError(
      `FALHA DE SCHEMA (PROFILE): Migration "${EXPECTED_PROFILE_MIGRATION}" não aplicada no banco PROFILE.`,
    );
  }
}

async function acquireAdvisoryLock(client, lockId) {
  const res = await client.query(
    "SELECT pg_try_advisory_lock($1::bigint) AS acquired;",
    [lockId],
  );
  if (!res.rows?.[0]?.acquired) {
    throw new ProfileBackfillError(
      "BLOQUEIO DE CONCORRÊNCIA: Não foi possível adquirir o advisory lock do banco PROFILE (outra operação em andamento).",
    );
  }
}

async function releaseAdvisoryLock(client, lockId) {
  await client.query("SELECT pg_advisory_unlock($1::bigint);", [lockId]);
}

function defaultPoolFactory(connectionString, role, logger, secretsToRedact) {
  const pool = new pg.Pool({
    connectionString,
    max: 1,
    connectionTimeoutMillis: 10000,
    types: createTimestampPreservingPgTypes(),
  });
  pool.on("error", (err) => {
    const warn =
      typeof logger?.warn === "function"
        ? logger.warn.bind(logger)
        : typeof logger?.log === "function"
          ? logger.log.bind(logger)
          : () => {};
    warn(
      `[profile-backfill] Erro em pool ocioso (${role}):`,
      sanitizeErrorMessage(err, secretsToRedact),
    );
  });
  return pool;
}

/**
 * Executa o backfill seguro e idempotente de `profile` (CORE -> PROFILE).
 * - `mode: "dry-run"` (padrão): sessões READ ONLY em CORE e PROFILE.
 * - `mode: "apply"`: CORE em READ ONLY; PROFILE com advisory lock, transação,
 *   inserção idempotente sem sobrescrita de divergências e validação integral pré-commit.
 */
export async function runProfileBackfill({
  coreUrl = undefined,
  profileUrl = undefined,
  mode = "dry-run",
  env = process.env,
  logger = console,
  poolFactory = null,
} = {}) {
  if (mode !== "dry-run" && mode !== "apply") {
    throw new ProfileBackfillConfigurationError(
      `Modo inválido "${String(mode)}". Permitido apenas "dry-run" ou "apply".`,
    );
  }

  const log = typeof logger?.log === "function" ? logger.log.bind(logger) : () => {};
  const errorLog =
    typeof logger?.error === "function" ? logger.error.bind(logger) : log;

  const resolvedCoreUrl = coreUrl !== undefined ? coreUrl : env?.DATABASE_URL;
  const resolvedProfileUrl =
    profileUrl !== undefined ? profileUrl : env?.DATABASE_URL_PROFILE;

  const validated = validateProfileBackfillConnections({
    coreUrl: resolvedCoreUrl,
    profileUrl: resolvedProfileUrl,
  });

  const secretsToRedact = [validated.coreUrl, validated.profileUrl];
  const createPool =
    typeof poolFactory === "function"
      ? poolFactory
      : (url, role) => defaultPoolFactory(url, role, logger, secretsToRedact);

  log(
    `[profile-backfill] Modo: ${mode.toUpperCase()} | Origem: ${validated.core.host}/${validated.core.dbName} -> Destino: ${validated.profile.host}/${validated.profile.dbName}`,
  );

  let corePool = null;
  let profilePool = null;
  let coreClient = null;
  let profileClient = null;
  let coreTxActive = false;
  let profileTxActive = false;
  let lockAcquired = false;

  try {
    corePool = createPool(validated.coreUrl, "core");
    coreClient = await corePool.connect();
    await coreClient.query("BEGIN READ ONLY");
    coreTxActive = true;

    profilePool = createPool(validated.profileUrl, "profile");
    profileClient = await profilePool.connect();

    if (mode === "apply") {
      await acquireAdvisoryLock(profileClient, PROFILE_BACKFILL_LOCK_ID);
      lockAcquired = true;
      await profileClient.query("BEGIN");
      profileTxActive = true;
    } else {
      await profileClient.query("BEGIN READ ONLY");
      profileTxActive = true;
    }

    // 1. Confirmar identidades reais e schemas
    const coreDbRes = await coreClient.query(
      `SELECT current_database() AS db_name;`,
    );
    const profileDbRes = await profileClient.query(
      `SELECT current_database() AS db_name;`,
    );
    const coreDbName = coreDbRes.rows?.[0]?.db_name ?? "unknown";
    const profileDbName = profileDbRes.rows?.[0]?.db_name ?? "unknown";

    const coreSchema = await inspectProfileSchema(coreClient, "CORE", {
      forbidRoleColumn: false,
    });
    await verifyProfileMigrationsApplied(profileClient);
    const profileSchema = await inspectProfileSchema(profileClient, "PROFILE", {
      forbidRoleColumn: true,
    });

    // 2. Ler exclusivamente as 21 colunas mapeadas (sem "role", sem tabelas extras)
    const coreRowsRes = await coreClient.query(
      buildProfileSelectSql(coreSchema),
    );
    const destRowsBeforeRes = await profileClient.query(
      buildProfileSelectSql(profileSchema),
    );

    const plan = analyzeProfileTransferPlan({
      sourceRows: coreRowsRes.rows ?? [],
      destRows: destRowsBeforeRes.rows ?? [],
    });

    if (plan.hasDivergences) {
      const report = {
        success: false,
        mode,
        readOnly: mode === "dry-run",
        identities: {
          core: { host: validated.core.host, database: coreDbName },
          profile: { host: validated.profile.host, database: profileDbName },
        },
        counts: {
          ...plan.counts,
          destCountAfter: plan.counts.destCountBefore,
          insertedCount: 0,
        },
        divergences: plan.divergences,
      };
      log("[profile-backfill] Relatório de divergências:", JSON.stringify(report, null, 2));
      throw new ProfileBackfillError(
        "ABORTADO: Divergências ou inconsistências detectadas entre CORE e PROFILE. Nenhum dado foi gravado ou alterado.",
        { report },
      );
    }

    if (mode === "dry-run") {
      await profileClient.query("ROLLBACK");
      profileTxActive = false;
      await coreClient.query("ROLLBACK");
      coreTxActive = false;

      const report = {
        success: true,
        mode: "dry-run",
        readOnly: true,
        identities: {
          core: { host: validated.core.host, database: coreDbName },
          profile: { host: validated.profile.host, database: profileDbName },
        },
        counts: {
          ...plan.counts,
          projectedDestCountAfter:
            plan.counts.destCountBefore + plan.counts.transferableCount,
          insertedCount: 0,
        },
        divergences: plan.divergences,
        validation: {
          sourceMatchesValid:
            plan.counts.sourceCount === plan.counts.validSourceCount,
          zeroDivergences: true,
        },
      };
      log("[profile-backfill] Dry-run concluído sem inconsistências:", JSON.stringify(report, null, 2));
      return report;
    }

    // 3. Aplicar inserções idempotentes (dentro da transação)
    const insertSql = `
      INSERT INTO "profile" (
        "userId", "nick", "displayName", "bio", "favorites", "avatarUrl", "bannerUrl",
        "accountType", "allowFollowers",
        "privacyLists", "privacyFavorites", "privacyHistory", "privacyComments", "privacyFollowers",
        "isVerified", "verifiedBlue", "badgeH", "badgeAdmin", "badgeNexus",
        "createdAt", "updatedAt"
      ) VALUES (
        $1, $2, $3, $4, $5, $6, $7,
        $8, $9,
        $10, $11, $12, $13, $14,
        $15, $16, $17, $18, $19,
        $20::timestamptz, $21::timestamptz
      );
    `;

    let insertedCount = 0;
    for (const rec of plan.toInsert) {
      const insertRes = await profileClient.query(insertSql, [
        rec.userId,
        rec.nick,
        rec.displayName,
        rec.bio,
        rec.favorites,
        rec.avatarUrl,
        rec.bannerUrl,
        rec.accountType,
        rec.allowFollowers,
        rec.privacyLists,
        rec.privacyFavorites,
        rec.privacyHistory,
        rec.privacyComments,
        rec.privacyFollowers,
        rec.isVerified,
        rec.verifiedBlue,
        rec.badgeH,
        rec.badgeAdmin,
        rec.badgeNexus,
        rec.createdAt,
        rec.updatedAt,
      ]);
      if ((insertRes?.rowCount ?? 0) !== 1) {
        throw new ProfileBackfillError(
          `FALHA DE ESCRITA: Inserção do perfil '${rec.userId}' não afetou exatamente 1 linha.`,
        );
      }
      insertedCount += 1;
    }

    // 4. Validação integral pré-commit (contagem + integridade de todos os 21 campos)
    const destRowsAfterRes = await profileClient.query(
      buildProfileSelectSql(profileSchema),
    );
    const afterRows = destRowsAfterRes.rows ?? [];
    const postCheck = {
      postTransferMissingIds: [],
      postTransferExtraIds: [],
      postTransferFieldMismatches: [],
    };

    const destAfterMap = new Map();
    for (let idx = 0; idx < afterRows.length; idx += 1) {
      const check = validateAndNormalizeProfileRecord(
        afterRows[idx],
        `profile.after[${idx}]`,
      );
      if (!check.valid) {
        postCheck.postTransferFieldMismatches.push({
          userId: typeof afterRows[idx]?.userId === "string" ? afterRows[idx].userId : null,
          differingFields: check.errors,
        });
        continue;
      }
      destAfterMap.set(check.record.userId, check.record);
      if (!plan.normalizedSourceById.has(check.record.userId)) {
        postCheck.postTransferExtraIds.push(check.record.userId);
      }
    }

    for (const [userId, srcRec] of plan.normalizedSourceById.entries()) {
      const destRec = destAfterMap.get(userId);
      if (!destRec) {
        postCheck.postTransferMissingIds.push(userId);
        continue;
      }
      const differingFields = diffProfileRecords(srcRec, destRec);
      if (differingFields.length > 0) {
        postCheck.postTransferFieldMismatches.push({
          userId,
          differingFields,
        });
      }
    }

    const countsMatch = afterRows.length === plan.counts.sourceCount;
    const postHasIssues =
      !countsMatch ||
      postCheck.postTransferMissingIds.length > 0 ||
      postCheck.postTransferExtraIds.length > 0 ||
      postCheck.postTransferFieldMismatches.length > 0;

    if (postHasIssues) {
      const report = {
        success: false,
        mode: "apply",
        readOnly: false,
        identities: {
          core: { host: validated.core.host, database: coreDbName },
          profile: { host: validated.profile.host, database: profileDbName },
        },
        counts: {
          ...plan.counts,
          insertedCount,
          destCountAfter: afterRows.length,
        },
        divergences: {
          ...plan.divergences,
          ...postCheck,
        },
      };
      log(
        "[profile-backfill] Falha na validação pré-commit:",
        JSON.stringify(report, null, 2),
      );
      throw new ProfileBackfillError(
        "FALHA DE VALIDAÇÃO PRÉ-COMMIT: Divergência de contagem ou campos detectada após inserção. Transação revertida (ROLLBACK).",
        { report },
      );
    }

    await profileClient.query("COMMIT");
    profileTxActive = false;
    await coreClient.query("ROLLBACK");
    coreTxActive = false;

    const report = {
      success: true,
      mode: "apply",
      readOnly: false,
      identities: {
        core: { host: validated.core.host, database: coreDbName },
        profile: { host: validated.profile.host, database: profileDbName },
      },
      counts: {
        ...plan.counts,
        insertedCount,
        destCountAfter: afterRows.length,
      },
      divergences: {
        ...plan.divergences,
        ...postCheck,
      },
      validation: {
        countsMatch: true,
        allRecordsVerified: true,
        preCommitVerified: true,
      },
    };
    log("[profile-backfill] Backfill concluído e validado:", JSON.stringify(report, null, 2));
    return report;
  } catch (err) {
    if (profileClient && profileTxActive) {
      try {
        await profileClient.query("ROLLBACK");
      } catch {
        // preserve original error
      }
    }
    if (err instanceof ProfileBackfillError || err instanceof ProfileBackfillConfigurationError) {
      errorLog(
        "[profile-backfill] Operação abortada:",
        sanitizeErrorMessage(err, secretsToRedact),
      );
      throw err;
    }
    const sanitized = sanitizeErrorMessage(err, secretsToRedact);
    errorLog("[profile-backfill] Falha inesperada:", sanitized);
    throw new ProfileBackfillError(sanitized, { cause: err });
  } finally {
    if (coreClient) {
      if (coreTxActive) {
        try {
          await coreClient.query("ROLLBACK");
        } catch {
          // ignore
        }
      }
      try {
        coreClient.release();
      } catch {
        // ignore
      }
    }

    if (profileClient) {
      if (lockAcquired) {
        try {
          await releaseAdvisoryLock(profileClient, PROFILE_BACKFILL_LOCK_ID);
        } catch {
          // ignore
        }
      }
      try {
        profileClient.release();
      } catch {
        // ignore
      }
    }

    if (corePool) {
      try {
        await corePool.end();
      } catch {
        // ignore
      }
    }

    if (profilePool) {
      try {
        await profilePool.end();
      } catch {
        // ignore
      }
    }
  }
}

export function parseProfileBackfillCliArgs(argv = []) {
  let mode = null;

  for (const arg of argv) {
    if (arg === "--dry-run") {
      if (mode !== null && mode !== "dry-run") {
        throw new ProfileBackfillConfigurationError(
          `Argumento conflitante: não combine --dry-run com --${mode}.`,
        );
      }
      mode = "dry-run";
    } else if (arg === "--apply") {
      if (mode !== null && mode !== "apply") {
        throw new ProfileBackfillConfigurationError(
          `Argumento conflitante: não combine --apply com --${mode}.`,
        );
      }
      mode = "apply";
    } else {
      throw new ProfileBackfillConfigurationError(
        `Argumento CLI desconhecido: ${arg}`,
      );
    }
  }

  return { mode: mode ?? "dry-run" };
}

function isMainModule(moduleUrl) {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === fileURLToPath(moduleUrl);
  } catch {
    return false;
  }
}

if (isMainModule(import.meta.url)) {
  console.error("[profile-backfill] BLOQUEADO: O banco Neon CORE antigo (DATABASE_URL) foi desativado operacionalmente. Nenhuma conexão, consulta, migration, backfill ou sincronização é permitida.");
  process.exit(1);
  try {
    const { mode } = parseProfileBackfillCliArgs(process.argv.slice(2));
    runProfileBackfill({ mode }).catch((err) => {
      console.error(
        "[profile-backfill] Erro fatal:",
        sanitizeErrorMessage(err, [
          process.env.DATABASE_URL,
          process.env.DATABASE_URL_PROFILE,
        ]),
      );
      process.exit(1);
    });
  } catch (err) {
    console.error(
      "[profile-backfill] Erro nos argumentos:",
      sanitizeErrorMessage(err, [
        process.env.DATABASE_URL,
        process.env.DATABASE_URL_PROFILE,
      ]),
    );
    process.exit(1);
  }
}
