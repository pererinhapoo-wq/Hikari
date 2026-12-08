import { z } from "zod";
import type { Sql } from "@/lib/db";
import { isAuthorizedAdminAccount } from "@/lib/auth/admin-guard";
import { isPererinhaUser } from "@/lib/identity/pererinha";
import { ensureUserProfile } from "@/lib/profile-provision";
import { resolveProfileSql } from "@/lib/profile-db";

export const VERIFIED_BLUE_LOG_KEY_PREFIX = "verified_blue_log:";

export class BlueVerifiedError extends Error {
  readonly status: 400 | 403 | 404 | 500;

  constructor(message: string, status: 400 | 403 | 404 | 500 = 400) {
    super(message);
    this.name = "BlueVerifiedError";
    this.status = status;
  }
}

export interface VerifiedBlueAuditEntry {
  id: string;
  action: "grant" | "revoke";
  targetUserId: string;
  targetName: string | null;
  targetNick: string | null;
  targetEmail: string | null;
  actorId: string;
  actorName: string;
  previousValue: boolean;
  newValue: boolean;
  createdAt: number;
}

export const setBlueVerifiedSchema = z.object({
  targetUserId: z.string().trim().min(1, "ID do usuário é obrigatório"),
  enabled: z.boolean(),
});

export interface SetBlueVerifiedResult {
  ok: true;
  targetUserId: string;
  verifiedBlue: boolean;
  changed: boolean;
  message: string;
}

export function isMissingVerifiedBlueColumnError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const errObj = err as { code?: unknown; message?: unknown; cause?: unknown };
  const causeObj =
    errObj.cause && typeof errObj.cause === "object"
      ? (errObj.cause as { code?: unknown; message?: unknown })
      : null;

  const code =
    typeof errObj.code === "string"
      ? errObj.code
      : typeof causeObj?.code === "string"
        ? causeObj.code
        : "";

  const message = `${typeof errObj.message === "string" ? errObj.message : ""} ${
    typeof causeObj?.message === "string" ? causeObj.message : ""
  }`;

  const isUndefinedColumn =
    code === "42703" || /column\b.*\bdoes not exist/i.test(message);
  if (!isUndefinedColumn) return false;

  return /\bverifiedblue\b/i.test(message);
}

function buildVerifiedBlueLogKey(timestampMs: number): string {
  const padded = String(Math.max(0, Math.floor(timestampMs))).padStart(15, "0");
  const rand = Math.random().toString(36).slice(2, 8);
  const key = `${VERIFIED_BLUE_LOG_KEY_PREFIX}${padded}-${rand}`;
  return key.length <= 128 ? key : key.slice(0, 128);
}

async function appendVerifiedBlueAuditEntry(
  sql: Sql,
  entry: VerifiedBlueAuditEntry,
): Promise<void> {
  const key = buildVerifiedBlueLogKey(entry.createdAt);
  await sql.query(
    `INSERT INTO "admin_settings" ("key", "value", "createdAt", "updatedAt")
     VALUES ($1, $2, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
     ON CONFLICT ("key") DO UPDATE
     SET "value" = EXCLUDED."value", "updatedAt" = CURRENT_TIMESTAMP;`,
    [key, JSON.stringify(entry)],
  );
}

export async function listVerifiedBlueAuditLogs(
  sql: Sql,
  limit = 50,
): Promise<VerifiedBlueAuditEntry[]> {
  const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
  const rows = await sql.query<{ key: string; value: string }>(
    `SELECT "key", "value"
     FROM "admin_settings"
     WHERE "key" LIKE $1
     ORDER BY "key" DESC
     LIMIT $2;`,
    [`${VERIFIED_BLUE_LOG_KEY_PREFIX}%`, safeLimit],
  );

  const entries: VerifiedBlueAuditEntry[] = [];
  for (const row of rows ?? []) {
    try {
      const parsed = JSON.parse(row.value) as Partial<VerifiedBlueAuditEntry>;
      if (
        parsed &&
        typeof parsed === "object" &&
        typeof parsed.id === "string" &&
        (parsed.action === "grant" || parsed.action === "revoke") &&
        typeof parsed.targetUserId === "string" &&
        typeof parsed.actorId === "string"
      ) {
        entries.push({
          id: parsed.id,
          action: parsed.action,
          targetUserId: parsed.targetUserId,
          targetName:
            typeof parsed.targetName === "string" ? parsed.targetName : null,
          targetNick:
            typeof parsed.targetNick === "string" ? parsed.targetNick : null,
          targetEmail:
            typeof parsed.targetEmail === "string" ? parsed.targetEmail : null,
          actorId: parsed.actorId,
          actorName:
            typeof parsed.actorName === "string"
              ? parsed.actorName
              : "Administrador",
          previousValue: Boolean(parsed.previousValue),
          newValue: Boolean(parsed.newValue),
          createdAt:
            typeof parsed.createdAt === "number" &&
            Number.isFinite(parsed.createdAt)
              ? parsed.createdAt
              : 0,
        });
      }
    } catch {
      // ignora registro malformado
    }
  }

  return entries;
}

export async function executeSetBlueVerified(
  sql: Sql,
  actor: { userId: string; email?: string | null; name?: string | null },
  rawInput: { targetUserId: string; enabled: boolean },
  profileSqlOverride?: Sql,
): Promise<SetBlueVerifiedResult> {
  const parsedResult = setBlueVerifiedSchema.safeParse(rawInput);
  if (!parsedResult.success) {
    throw new BlueVerifiedError(
      parsedResult.error.issues[0]?.message || "Dados inválidos.",
      400,
    );
  }

  const parsed = parsedResult.data;

  // 1. Validação canônica de administrador no servidor (nunca confiar no cliente ou em dev-user)
  const actorRows = await sql.query<{
    email: string | null;
    name: string | null;
    role: string | null;
  }>(
    `SELECT u."email", u."name", p."role"
     FROM "user" u
     LEFT JOIN "profile" p ON p."userId" = u."id"
     WHERE u."id" = $1
     LIMIT 1;`,
    [actor.userId],
  );
  const actorRow = actorRows[0];
  const authorized = await isAuthorizedAdminAccount({
    userId: actor.userId,
    email: actorRow?.email ?? actor.email ?? null,
    profileRole: actorRow?.role ?? null,
  });

  if (!authorized) {
    throw new BlueVerifiedError(
      "Acesso negado. Apenas administradores autorizados podem conceder ou retirar o selo verificado azul.",
      403,
    );
  }

  // 2. Proteção incondicional do selo exclusivo do Pererinha baseado exclusivamente em pererinha_id
  if (isPererinhaUser(parsed.targetUserId)) {
    throw new BlueVerifiedError(
      "O selo verificado exclusivo do Pererinha é permanente e protegido pelo ID oficial, não podendo ser concedido, removido ou alterado por este fluxo administrativo.",
      403,
    );
  }

  // 3. Verifica se o usuário alvo existe
  const targetUsers = await sql.query<{
    id: string;
    name: string | null;
    email: string | null;
    image: string | null;
  }>(
    `SELECT "id", "name", "email", "image"
     FROM "user"
     WHERE "id" = $1
     LIMIT 1;`,
    [parsed.targetUserId],
  );
  const targetUser = targetUsers[0];
  if (!targetUser) {
    throw new BlueVerifiedError("Usuário não encontrado.", 404);
  }

  // 4. Garante que exista registro na tabela "profile" do banco PROFILE antes de consultar/atualizar
  const profileSql = await resolveProfileSql(profileSqlOverride);
  await ensureUserProfile(profileSql, {
    id: targetUser.id,
    name: targetUser.name,
    image: targetUser.image,
  });

  let currentRows: Array<{
    verifiedBlue: boolean;
    nick: string | null;
    displayName: string | null;
  }>;
  try {
    currentRows = await profileSql.query<{
      verifiedBlue: boolean;
      nick: string | null;
      displayName: string | null;
    }>(
      `SELECT
         COALESCE("verifiedBlue", false) as "verifiedBlue",
         "nick",
         "displayName"
       FROM "profile"
       WHERE "userId" = $1
       LIMIT 1;`,
      [parsed.targetUserId],
    );
  } catch (err) {
    if (isMissingVerifiedBlueColumnError(err)) {
      throw new BlueVerifiedError(
        "A coluna verifiedBlue (migração 0054_profile_blue_verified.sql) ainda não foi aplicada ao banco de dados.",
        500,
      );
    }
    throw err;
  }

  const currentProfile = currentRows[0];
  const previousValue = Boolean(currentProfile?.verifiedBlue);
  const targetLabel =
    currentProfile?.displayName || targetUser.name || currentProfile?.nick || targetUser.email || parsed.targetUserId;

  // Idempotência: se o estado desejado já está persistido, retorna sem duplicar log de auditoria
  if (previousValue === parsed.enabled) {
    return {
      ok: true,
      targetUserId: parsed.targetUserId,
      verifiedBlue: parsed.enabled,
      changed: false,
      message: parsed.enabled
        ? `O usuário "${targetLabel}" já possui o selo verificado azul.`
        : `O usuário "${targetLabel}" já não possui o selo verificado azul.`,
    };
  }

  let updatedRows: Array<{ verifiedBlue: boolean }>;
  try {
    updatedRows = await profileSql.query<{ verifiedBlue: boolean }>(
      `UPDATE "profile"
       SET
         "verifiedBlue" = $1,
         "updatedAt" = CURRENT_TIMESTAMP
       WHERE "userId" = $2
       RETURNING COALESCE("verifiedBlue", false) as "verifiedBlue";`,
      [parsed.enabled, parsed.targetUserId],
    );
  } catch (err) {
    if (isMissingVerifiedBlueColumnError(err)) {
      throw new BlueVerifiedError(
        "A coluna verifiedBlue (migração 0054_profile_blue_verified.sql) ainda não foi aplicada ao banco de dados.",
        500,
      );
    }
    throw err;
  }

  const newValue = Boolean(updatedRows[0]?.verifiedBlue);
  const nowMs = Date.now();
  const actorName =
    actorRow?.name?.trim() ||
    actor.name?.trim() ||
    actorRow?.email ||
    actor.email ||
    "Administrador";

  await appendVerifiedBlueAuditEntry(sql, {
    id: `vblog-${nowMs}-${Math.random().toString(36).slice(2, 7)}`,
    action: parsed.enabled ? "grant" : "revoke",
    targetUserId: parsed.targetUserId,
    targetName: currentProfile?.displayName || targetUser.name || null,
    targetNick: currentProfile?.nick ?? null,
    targetEmail: targetUser.email ?? null,
    actorId: actor.userId,
    actorName,
    previousValue,
    newValue,
    createdAt: nowMs,
  });

  return {
    ok: true,
    targetUserId: parsed.targetUserId,
    verifiedBlue: newValue,
    changed: true,
    message: newValue
      ? `Selo verificado azul concedido para "${targetLabel}".`
      : `Selo verificado azul retirado de "${targetLabel}".`,
  };
}
