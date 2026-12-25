import { del as vercelBlobDel, list as vercelBlobList } from "@vercel/blob";
import { getSql, isLegacyCoreDisabled, type Sql } from "@/lib/db";
import { getCommentsSql } from "@/lib/comments-db";
import { getProfileSql } from "@/lib/profile-db";
import {
  assertCommentsWritesAllowed,
  type CommentsMaintenancePermit,
} from "@/lib/settings/comments-maintenance.server";
import {
  CATEGORY_POLICIES,
  IMAGE_CATEGORIES,
  type ImageCategory,
} from "./image-storage";

export type SqlExecutor = Pick<Sql, "query">;

export type BlobDeleteFn = (
  urlOrUrls: string | string[],
  options?: { token?: string },
) => Promise<void>;

export interface BlobListItem {
  url: string;
  pathname: string;
  size: number;
  uploadedAt: Date | string;
}

export interface BlobListPage {
  blobs: BlobListItem[];
  hasMore: boolean;
  cursor?: string;
}

export type BlobListFn = (options?: {
  token?: string;
  cursor?: string;
  limit?: number;
  prefix?: string;
}) => Promise<BlobListPage>;

export interface BlobCleanupOptions {
  sql?: SqlExecutor;
  commentsSql?: SqlExecutor | null;
  profileSql?: SqlExecutor | null;
  del?: BlobDeleteFn;
  token?: string;
  reason?: string;
}

export interface BlobCleanupResult {
  ok: boolean;
  aborted: boolean;
  reason?: string;
  deleted: string[];
  skippedReferenced: string[];
  skippedUnmanaged: string[];
  skippedNoToken: string[];
  failed: Array<{ pathname: string; error: string }>;
  abortError?: string;
}

export type OrphanClassification =
  | "ATIVO"
  | "POSSÍVEL ÓRFÃO"
  | "ÓRFÃO COMPROVADO"
  | "INCONCLUSIVO";

export interface BlobOrphanAuditEntry {
  url: string;
  pathname: string;
  category: ImageCategory | "unknown";
  size: number;
  uploadedAt: string;
  classification: OrphanClassification;
  referenceSources: string[];
  justification: string;
}

export interface BlobOrphanAuditReport {
  ok: boolean;
  configured: boolean;
  deletionExecuted: false;
  generatedAt: string;
  error?: string;
  totalListedBlobs: number;
  totalListedBytes: number;
  countsByClassification: Record<OrphanClassification, number>;
  bytesByClassification: Record<OrphanClassification, number>;
  countsByCategory: Record<string, { count: number; bytes: number }>;
  entries: BlobOrphanAuditEntry[];
}

export interface BlobAuditOptions {
  sql?: SqlExecutor;
  commentsSql?: SqlExecutor | null;
  profileSql?: SqlExecutor | null;
  list?: BlobListFn;
  token?: string;
  prefix?: string;
  maxObjects?: number;
  includeEntries?: boolean;
}

const FOLDER_TO_CATEGORY = new Map<string, ImageCategory>(
  IMAGE_CATEGORIES.map((category) => [CATEGORY_POLICIES[category].folder, category]),
);

const MANAGED_FOLDER_PREFIXES = IMAGE_CATEGORIES.map(
  (category) => `${CATEGORY_POLICIES[category].folder}/`,
);

function normalizeCandidateUrl(url: unknown): string | null {
  if (typeof url !== "string") return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  return trimmed;
}

/**
 * Resolve apenas o token oficial de leitura/escrita do Vercel Blob.
 */
export function resolveBlobToken(explicitToken?: string): string | null {
  const token =
    explicitToken?.trim() ||
    (typeof process !== "undefined" ? process.env?.BLOB_READ_WRITE_TOKEN?.trim() : "") ||
    "";
  return token || null;
}

/**
 * Identifica estritamente se uma URL pertence ao bucket gerenciado do Vercel Blob
 * dentro das pastas oficiais do Hikari (`hikari/...`).
 * Nunca retorna true para `blob:`, `data:`, caminhos `/assets/...` ou URLs externas.
 */
export function isManagedVercelBlobUrl(url: unknown): url is string {
  return extractManagedBlobPathname(url) !== null;
}

/**
 * Extrai e valida o pathname interno de uma URL oficial do Vercel Blob.
 * Impede Path Traversal (`..`, `\`, caracteres nulos) e pastas fora do escopo Hikari.
 */
export function extractManagedBlobPathname(url: unknown): string | null {
  const trimmed = normalizeCandidateUrl(url);
  if (!trimmed || !trimmed.startsWith("https://")) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== "https:") {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  if (
    host !== "blob.vercel-storage.com" &&
    !host.endsWith(".blob.vercel-storage.com")
  ) {
    return null;
  }

  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(parsed.pathname);
  } catch {
    return null;
  }

  const cleanPathname = decodedPath.replace(/^\/+/, "");
  if (
    !cleanPathname ||
    cleanPathname.includes("..") ||
    cleanPathname.includes("\\") ||
    cleanPathname.includes("\0")
  ) {
    return null;
  }

  const matchesManagedFolder = MANAGED_FOLDER_PREFIXES.some((prefix) =>
    cleanPathname.startsWith(prefix),
  );
  if (!matchesManagedFolder) {
    return null;
  }

  return cleanPathname;
}

/**
 * Resolve a categoria oficial do Hikari a partir do pathname do Vercel Blob.
 */
export function resolveCategoryFromBlobPathname(
  pathname: string,
): ImageCategory | "unknown" {
  for (const [folder, category] of FOLDER_TO_CATEGORY.entries()) {
    if (pathname.startsWith(`${folder}/`)) {
      return category;
    }
  }
  return "unknown";
}

/**
 * Normaliza o prefixo de ator exatamente como `generateSafeStoragePath()` em `image-storage.ts`.
 */
export function normalizeActorBlobPrefix(actorId: string): string {
  return actorId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 16);
}

/**
 * Verifica autorização/propriedade de uma URL do Vercel Blob para operações de limpeza
 * iniciadas pelo cliente (ex.: cancelamento/substituição antes de salvar).
 * - Categorias administrativas (`anime-covers`, `anime-banners`, `season-images`, `episode-thumbnails`)
 *   exigem `isAdmin === true`.
 * - Categorias de usuário (`profile-avatars`, `profile-banners`, `comment-images`) exigem que o arquivo
 *   possua o prefixo do `actorId` autenticado.
 */
export function doesBlobBelongToActor(
  url: string,
  actorId: string,
  isAdmin: boolean,
): boolean {
  const pathname = extractManagedBlobPathname(url);
  if (!pathname) return false;

  const category = resolveCategoryFromBlobPathname(pathname);
  if (category === "unknown") return false;

  const policy = CATEGORY_POLICIES[category];
  if (policy.requiresAdmin) {
    return isAdmin === true;
  }

  const cleanActorPrefix = normalizeActorBlobPrefix(actorId);
  if (!cleanActorPrefix) return false;

  const relativeFilename = pathname.slice(policy.folder.length + 1);
  if (!relativeFilename || relativeFilename.includes("/")) {
    return false;
  }

  return relativeFilename.startsWith(`${cleanActorPrefix}-`);
}

function normalizeRows<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  if (result && typeof result === "object" && "rows" in result) {
    const rows = (result as { rows?: unknown }).rows;
    return Array.isArray(rows) ? (rows as T[]) : [];
  }
  return [];
}

/**
 * Consulta todas as tabelas persistentes dos bancos CORE, COMMENTS e PROFILE que armazenam URLs
 * de imagem para identificar com segurança se alguma URL candidata ainda está referenciada.
 *
 * FALHA FECHADA: se a consulta em CORE, COMMENTS ou PROFILE falhar (ou DATABASE_URL_COMMENTS /
 * DATABASE_URL_PROFILE estiverem ausentes), lança erro para impedir exclusão indevida.
 * Nunca faz fallback para o CORE.
 */
export async function findActiveImageReferences(
  sql: SqlExecutor,
  candidateUrls: string[],
  commentsSql?: SqlExecutor | null,
  profileSql?: SqlExecutor | null,
): Promise<Set<string>> {
  const uniqueUrls = Array.from(
    new Set(
      candidateUrls
        .map((u) => normalizeCandidateUrl(u))
        .filter((u): u is string => Boolean(u)),
    ),
  );

  if (uniqueUrls.length === 0) {
    return new Set<string>();
  }

  const corePromise = sql.query<{ ref_url: string | null }>(
    `
      SELECT DISTINCT ref_url
      FROM (
        SELECT btrim("image") AS ref_url FROM "user" WHERE "image" = ANY($1::text[])
        UNION ALL
        SELECT btrim("cover") AS ref_url FROM "catalog_anime" WHERE "cover" = ANY($1::text[])
        UNION ALL
        SELECT btrim("banner") AS ref_url FROM "catalog_anime" WHERE "banner" = ANY($1::text[])
        UNION ALL
        SELECT btrim("thumbnail") AS ref_url FROM "catalog_episode" WHERE "thumbnail" = ANY($1::text[])
        UNION ALL
        SELECT btrim("imageUrl") AS ref_url FROM "catalog_character" WHERE "imageUrl" = ANY($1::text[])
        UNION ALL
        SELECT btrim("logoUrl") AS ref_url FROM "catalog_studio" WHERE "logoUrl" = ANY($1::text[])
        UNION ALL
        SELECT btrim("logoUrl") AS ref_url FROM "catalog_company" WHERE "logoUrl" = ANY($1::text[])
        UNION ALL
        SELECT btrim("imageUrl") AS ref_url FROM "catalog_person" WHERE "imageUrl" = ANY($1::text[])
      ) refs
      WHERE ref_url IS NOT NULL AND ref_url <> '';
    `,
    [uniqueUrls],
  );

  const commentsPromise = (async () => {
    if (commentsSql === null) {
      return [] as Array<{ ref_url: string | null }>;
    }
    const resolvedCommentsSql = commentsSql ?? (await getCommentsSql());
    const commentRes = await resolvedCommentsSql.query<{ ref_url: string | null }>(
      `
        SELECT DISTINCT btrim("imageUrl") AS ref_url
        FROM "comment"
        WHERE "imageUrl" = ANY($1::text[])
          AND "imageUrl" IS NOT NULL
          AND "imageUrl" <> '';
      `,
      [uniqueUrls],
    );
    return normalizeRows<{ ref_url: string | null }>(commentRes);
  })();

  const profilePromise = (async () => {
    if (profileSql === null) {
      return [] as Array<{ ref_url: string | null }>;
    }
    const resolvedProfileSql = profileSql ?? (await getProfileSql());
    const profileRes = await resolvedProfileSql.query<{ ref_url: string | null }>(
      `
        SELECT DISTINCT ref_url
        FROM (
          SELECT btrim("avatarUrl") AS ref_url FROM "profile" WHERE "avatarUrl" = ANY($1::text[])
          UNION ALL
          SELECT btrim("bannerUrl") AS ref_url FROM "profile" WHERE "bannerUrl" = ANY($1::text[])
        ) p_refs
        WHERE ref_url IS NOT NULL AND ref_url <> '';
      `,
      [uniqueUrls],
    );
    return normalizeRows<{ ref_url: string | null }>(profileRes);
  })();

  const [queryResult, commentRows, profileRows] = await Promise.all([
    corePromise,
    commentsPromise,
    profilePromise,
  ]);

  const referenced = new Set<string>();
  for (const row of normalizeRows<{ ref_url: string | null }>(queryResult)) {
    const clean = normalizeCandidateUrl(row?.ref_url);
    if (clean) referenced.add(clean);
  }
  for (const row of commentRows) {
    const clean = normalizeCandidateUrl(row?.ref_url);
    if (clean) referenced.add(clean);
  }
  for (const row of profileRows) {
    const clean = normalizeCandidateUrl(row?.ref_url);
    if (clean) referenced.add(clean);
  }
  return referenced;
}

/**
 * Remove com segurança apenas objetos do Vercel Blob que:
 * 1. São URLs válidas e gerenciadas do Hikari no Vercel Blob (`https://...blob.vercel-storage.com/hikari/...`).
 * 2. Possuem `BLOB_READ_WRITE_TOKEN` configurado.
 * 3. Têm ZERO referências comprovadas em todas as tabelas do banco de dados.
 *
 * Garantias:
 * - Se a verificação de referências no DB falhar -> ABORTA (fail-closed: nunca exclui no escuro).
 * - Se `del()` falhar ou faltar token -> FAIL-OPEN para o chamador (nunca quebra operação no DB).
 * - Nunca expõe tokens ou URLs completas nos logs.
 */
export async function deleteUnreferencedBlobsSafely(
  urls: Array<string | null | undefined>,
  options: BlobCleanupOptions = {},
): Promise<BlobCleanupResult> {
  const uniqueInputs = Array.from(
    new Set(
      urls
        .map((u) => normalizeCandidateUrl(u))
        .filter((u): u is string => Boolean(u)),
    ),
  );

  const managedUrls: string[] = [];
  const skippedUnmanaged: string[] = [];

  for (const url of uniqueInputs) {
    if (isManagedVercelBlobUrl(url)) {
      managedUrls.push(url);
    } else {
      skippedUnmanaged.push(url);
    }
  }

  if (managedUrls.length === 0) {
    return {
      ok: true,
      aborted: false,
      reason: options.reason,
      deleted: [],
      skippedReferenced: [],
      skippedUnmanaged,
      skippedNoToken: [],
      failed: [],
    };
  }

  const token = resolveBlobToken(options.token);
  if (!token) {
    return {
      ok: true,
      aborted: false,
      reason: options.reason,
      deleted: [],
      skippedReferenced: [],
      skippedUnmanaged,
      skippedNoToken: managedUrls,
      failed: [],
    };
  }

  let referencedSet: Set<string>;
  if (!options.sql && isLegacyCoreDisabled()) {
    return {
      ok: false,
      aborted: true,
      reason: options.reason,
      deleted: [],
      skippedReferenced: [],
      skippedUnmanaged,
      skippedNoToken: [],
      failed: [],
      abortError:
        "Neon CORE legado (DATABASE_URL) desativado operacionalmente; limpeza abortada para preservar imagens existentes.",
    };
  }
  try {
    const sql = options.sql ?? (await getSql());
    referencedSet = await findActiveImageReferences(
      sql,
      managedUrls,
      options.commentsSql,
      options.profileSql,
    );
  } catch (err) {
    const errMsg =
      err instanceof Error ? err.message : "Falha na consulta de referências no DB.";
    console.warn(
      `[blob-cleanup] Verificação de referências falhou (${options.reason ?? "cleanup"}); exclusão abortada por segurança.`,
    );
    return {
      ok: false,
      aborted: true,
      reason: options.reason,
      deleted: [],
      skippedReferenced: [],
      skippedUnmanaged,
      skippedNoToken: [],
      failed: [],
      abortError: errMsg,
    };
  }

  const skippedReferenced: string[] = [];
  const toDelete: string[] = [];

  for (const url of managedUrls) {
    if (referencedSet.has(url)) {
      skippedReferenced.push(url);
    } else {
      toDelete.push(url);
    }
  }

  if (toDelete.length === 0) {
    return {
      ok: true,
      aborted: false,
      reason: options.reason,
      deleted: [],
      skippedReferenced,
      skippedUnmanaged,
      skippedNoToken: [],
      failed: [],
    };
  }

  const delFn: BlobDeleteFn =
    options.del ??
    (async (target, delOpts) => {
      await vercelBlobDel(target, delOpts);
    });

  const deleted: string[] = [];
  const failed: Array<{ pathname: string; error: string }> = [];

  for (const url of toDelete) {
    const pathname = extractManagedBlobPathname(url) ?? "unknown";
    try {
      await delFn(url, { token });
      deleted.push(url);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      failed.push({ pathname, error: msg });
      console.warn(
        `[blob-cleanup] Falha não bloqueante ao excluir objeto (${options.reason ?? "cleanup"}): ${pathname}`,
      );
    }
  }

  return {
    ok: failed.length === 0,
    aborted: false,
    reason: options.reason,
    deleted,
    skippedReferenced,
    skippedUnmanaged,
    skippedNoToken: [],
    failed,
  };
}

/**
 * Coleta recursivamente todos os IDs e URLs de imagem de um comentário e de
 * toda a sua subárvore de respostas ANTES que `DELETE FROM "comment"` acione `ON DELETE CASCADE`.
 */
export async function collectCommentTreeImageUrls(
  sql: SqlExecutor,
  rootCommentId: string,
): Promise<{ commentIds: string[]; imageUrls: string[] }> {
  const cleanId = rootCommentId.trim();
  if (!cleanId) {
    return { commentIds: [], imageUrls: [] };
  }

  const treeResult = await sql.query<{ id: string; imageUrl: string | null }>(
    `
      WITH RECURSIVE comment_tree AS (
        SELECT "id", "imageUrl", 0 AS depth, ARRAY["id"]::text[] AS visited
        FROM "comment"
        WHERE "id" = $1
        UNION ALL
        SELECT c."id", c."imageUrl", ct.depth + 1, ct.visited || c."id"
        FROM "comment" c
        INNER JOIN comment_tree ct ON c."parentId" = ct."id"
        WHERE ct.depth < 500
          AND NOT (c."id" = ANY(ct.visited))
      )
      SELECT "id", "imageUrl"
      FROM comment_tree;
    `,
    [cleanId],
  );

  const rows = normalizeRows<{ id: string; imageUrl: string | null }>(treeResult);
  const commentIds: string[] = [];
  const imageUrlSet = new Set<string>();

  for (const row of rows) {
    if (row?.id) commentIds.push(String(row.id));
    const cleanImg = normalizeCandidateUrl(row?.imageUrl);
    if (cleanImg) imageUrlSet.add(cleanImg);
  }

  return {
    commentIds,
    imageUrls: Array.from(imageUrlSet),
  };
}

/**
 * Exclui um comentário (e em cascata suas respostas) no banco COMMENTS coletando antes
 * todas as URLs de imagem da árvore para limpeza segura pós-commit no Vercel Blob.
 */
export async function deleteCommentTreeAndCleanupBlobs(
  commentsSql: SqlExecutor,
  commentId: string,
  options: Omit<BlobCleanupOptions, "sql" | "commentsSql"> & {
    coreSql?: SqlExecutor;
    profileSql?: SqlExecutor | null;
    maintenancePermit?: CommentsMaintenancePermit | null;
  } = {},
): Promise<{
  deletedCount: number;
  commentIds: string[];
  imageUrls: string[];
  cleanup: BlobCleanupResult;
}> {
  await assertCommentsWritesAllowed(
    options.coreSql ??
      (async () => {
        const { getHikariAdminSql } = await import("@/lib/hikari-admin-db.server");
        return getHikariAdminSql();
      }),
    {
      permit: options.maintenancePermit,
    },
  );

  const { commentIds, imageUrls } = await collectCommentTreeImageUrls(commentsSql, commentId);

  const deleteRes = await commentsSql.query<{ id: string }>(
    `DELETE FROM "comment" WHERE "id" = $1 RETURNING "id";`,
    [commentId],
  );
  const deletedRows = normalizeRows<{ id: string }>(deleteRes);
  const deletedCount = deletedRows.length > 0 ? Math.max(deletedRows.length, commentIds.length) : 0;

  let cleanup: BlobCleanupResult;
  if (deletedRows.length > 0 && imageUrls.length > 0) {
    cleanup = await deleteUnreferencedBlobsSafely(imageUrls, {
      ...options,
      sql: options.coreSql,
      commentsSql,
      profileSql: options.profileSql,
      reason: options.reason ?? "comment_tree_delete",
    });
  } else {
    cleanup = {
      ok: true,
      aborted: false,
      reason: options.reason ?? "comment_tree_delete",
      deleted: [],
      skippedReferenced: [],
      skippedUnmanaged: [],
      skippedNoToken: [],
      failed: [],
    };
  }

  return {
    deletedCount,
    commentIds,
    imageUrls,
    cleanup,
  };
}

function addRefSource(
  map: Map<string, Set<string>>,
  url: unknown,
  sourceLabel: string,
): void {
  const clean = normalizeCandidateUrl(url);
  if (!clean) return;
  let set = map.get(clean);
  if (!set) {
    set = new Set<string>();
    map.set(clean, set);
  }
  set.add(sourceLabel);
}

/**
 * AUDITORIA SOMENTE LEITURA (FASE G) DO VERCEL BLOB.
 * Lista objetos via `@vercel/blob` `list()` e compara com todas as tabelas do PostgreSQL,
 * incluindo registros arquivados e snapshots JSONB de usuários (`animeSnapshot`).
 * NUNCA executa `del()` ou qualquer exclusão em massa.
 */
export async function auditVercelBlobOrphans(
  options: BlobAuditOptions = {},
): Promise<BlobOrphanAuditReport> {
  const generatedAt = new Date().toISOString();
  const countsByClassification: Record<OrphanClassification, number> = {
    ATIVO: 0,
    "POSSÍVEL ÓRFÃO": 0,
    "ÓRFÃO COMPROVADO": 0,
    INCONCLUSIVO: 0,
  };
  const bytesByClassification: Record<OrphanClassification, number> = {
    ATIVO: 0,
    "POSSÍVEL ÓRFÃO": 0,
    "ÓRFÃO COMPROVADO": 0,
    INCONCLUSIVO: 0,
  };
  const countsByCategory: Record<string, { count: number; bytes: number }> = {};

  const token = resolveBlobToken(options.token);
  if (!token) {
    return {
      ok: false,
      configured: false,
      deletionExecuted: false,
      generatedAt,
      error:
        "BLOB_READ_WRITE_TOKEN não configurado neste ambiente. Auditoria somente leitura do bucket real do Vercel Blob requer token de leitura ativo.",
      totalListedBlobs: 0,
      totalListedBytes: 0,
      countsByClassification,
      bytesByClassification,
      countsByCategory,
      entries: [],
    };
  }

  const listFn: BlobListFn =
    options.list ??
    (async (listOpts) => {
      return (await vercelBlobList(listOpts)) as BlobListPage;
    });

  const maxObjects = Math.max(1, Math.min(10000, options.maxObjects ?? 2000));
  const listedBlobs: BlobListItem[] = [];
  let cursor: string | undefined;

  try {
    do {
      const page = await listFn({
        token,
        cursor,
        limit: Math.min(500, maxObjects - listedBlobs.length),
        prefix: options.prefix ?? "hikari/",
      });
      for (const blob of page.blobs ?? []) {
        listedBlobs.push(blob);
        if (listedBlobs.length >= maxObjects) break;
      }
      cursor = page.hasMore ? page.cursor : undefined;
    } while (cursor && listedBlobs.length < maxObjects);
  } catch (err) {
    return {
      ok: false,
      configured: true,
      deletionExecuted: false,
      generatedAt,
      error: `Falha ao listar objetos no Vercel Blob: ${err instanceof Error ? err.message : String(err)}`,
      totalListedBlobs: 0,
      totalListedBytes: 0,
      countsByClassification,
      bytesByClassification,
      countsByCategory,
      entries: [],
    };
  }

  const canonicalRefs = new Map<string, Set<string>>();
  const snapshotRefs = new Map<string, Set<string>>();
  let dbAuditComplete = true;
  let dbAuditError: string | undefined;

  try {
    if (!options.sql && isLegacyCoreDisabled()) {
      throw new Error(
        "Neon CORE legado (DATABASE_URL) desativado operacionalmente; auditoria parcial.",
      );
    }
    const sql = options.sql ?? (await getSql());
    const resolvedCommentsSql =
      options.commentsSql !== undefined ? options.commentsSql : await getCommentsSql();
    const resolvedProfileSql =
      options.profileSql !== undefined ? options.profileSql : await getProfileSql();

    const [primaryRes, commentRes, profileRes, snapshotRes] = await Promise.all([
      sql.query<{ source: string; ref_url: string | null }>(`
        SELECT 'user.image' AS source, btrim("image") AS ref_url FROM "user" WHERE "image" IS NOT NULL AND "image" <> ''
        UNION ALL
        SELECT CASE WHEN "archived_at" IS NULL THEN 'catalog_anime.cover' ELSE 'catalog_anime(archived).cover' END AS source, btrim("cover") AS ref_url FROM "catalog_anime" WHERE "cover" IS NOT NULL AND "cover" <> ''
        UNION ALL
        SELECT CASE WHEN "archived_at" IS NULL THEN 'catalog_anime.banner' ELSE 'catalog_anime(archived).banner' END AS source, btrim("banner") AS ref_url FROM "catalog_anime" WHERE "banner" IS NOT NULL AND "banner" <> ''
        UNION ALL
        SELECT 'catalog_episode.thumbnail' AS source, btrim("thumbnail") AS ref_url FROM "catalog_episode" WHERE "thumbnail" IS NOT NULL AND "thumbnail" <> ''
        UNION ALL
        SELECT 'catalog_character.imageUrl' AS source, btrim("imageUrl") AS ref_url FROM "catalog_character" WHERE "imageUrl" IS NOT NULL AND "imageUrl" <> ''
        UNION ALL
        SELECT 'catalog_studio.logoUrl' AS source, btrim("logoUrl") AS ref_url FROM "catalog_studio" WHERE "logoUrl" IS NOT NULL AND "logoUrl" <> ''
        UNION ALL
        SELECT 'catalog_company.logoUrl' AS source, btrim("logoUrl") AS ref_url FROM "catalog_company" WHERE "logoUrl" IS NOT NULL AND "logoUrl" <> ''
        UNION ALL
        SELECT 'catalog_person.imageUrl' AS source, btrim("imageUrl") AS ref_url FROM "catalog_person" WHERE "imageUrl" IS NOT NULL AND "imageUrl" <> '';
      `),
      resolvedCommentsSql
        ? resolvedCommentsSql.query<{ source: string; ref_url: string | null }>(`
            SELECT 'comment.imageUrl' AS source, btrim("imageUrl") AS ref_url
            FROM "comment"
            WHERE "imageUrl" IS NOT NULL AND "imageUrl" <> '';
          `)
        : Promise.resolve([] as Array<{ source: string; ref_url: string | null }>),
      resolvedProfileSql
        ? resolvedProfileSql.query<{ source: string; ref_url: string | null }>(`
            SELECT 'profile.avatarUrl' AS source, btrim("avatarUrl") AS ref_url FROM "profile" WHERE "avatarUrl" IS NOT NULL AND "avatarUrl" <> ''
            UNION ALL
            SELECT 'profile.bannerUrl' AS source, btrim("bannerUrl") AS ref_url FROM "profile" WHERE "bannerUrl" IS NOT NULL AND "bannerUrl" <> '';
          `)
        : Promise.resolve([] as Array<{ source: string; ref_url: string | null }>),
      sql.query<{ source: string; ref_url: string | null }>(`
        SELECT 'user_anime_tracking.animeSnapshot.cover' AS source, btrim("animeSnapshot"->>'cover') AS ref_url
        FROM "user_anime_tracking" WHERE "animeSnapshot"->>'cover' IS NOT NULL
        UNION ALL
        SELECT 'user_anime_tracking.animeSnapshot.banner' AS source, btrim("animeSnapshot"->>'banner') AS ref_url
        FROM "user_anime_tracking" WHERE "animeSnapshot"->>'banner' IS NOT NULL
        UNION ALL
        SELECT 'user_favorite.animeSnapshot.cover' AS source, btrim("animeSnapshot"->>'cover') AS ref_url
        FROM "user_favorite" WHERE "animeSnapshot"->>'cover' IS NOT NULL
        UNION ALL
        SELECT 'user_favorite.animeSnapshot.banner' AS source, btrim("animeSnapshot"->>'banner') AS ref_url
        FROM "user_favorite" WHERE "animeSnapshot"->>'banner' IS NOT NULL
        UNION ALL
        SELECT 'user_custom_list_item.animeSnapshot.cover' AS source, btrim("animeSnapshot"->>'cover') AS ref_url
        FROM "user_custom_list_item" WHERE "animeSnapshot"->>'cover' IS NOT NULL
        UNION ALL
        SELECT 'user_custom_list_item.animeSnapshot.banner' AS source, btrim("animeSnapshot"->>'banner') AS ref_url
        FROM "user_custom_list_item" WHERE "animeSnapshot"->>'banner' IS NOT NULL;
      `),
    ]);

    for (const row of normalizeRows<{ source: string; ref_url: string | null }>(primaryRes)) {
      addRefSource(canonicalRefs, row.ref_url, row.source);
    }
    for (const row of normalizeRows<{ source: string; ref_url: string | null }>(commentRes)) {
      addRefSource(canonicalRefs, row.ref_url, row.source);
    }
    for (const row of normalizeRows<{ source: string; ref_url: string | null }>(profileRes)) {
      addRefSource(canonicalRefs, row.ref_url, row.source);
    }
    for (const row of normalizeRows<{ source: string; ref_url: string | null }>(snapshotRes)) {
      addRefSource(snapshotRefs, row.ref_url, row.source);
    }
  } catch (err) {
    dbAuditComplete = false;
    dbAuditError = err instanceof Error ? err.message : String(err);
  }

  let totalListedBytes = 0;
  const entries: BlobOrphanAuditEntry[] = [];
  const includeEntries = options.includeEntries !== false;

  for (const blob of listedBlobs) {
    const cleanUrl = normalizeCandidateUrl(blob.url) ?? blob.url;
    const size = typeof blob.size === "number" && Number.isFinite(blob.size) ? blob.size : 0;
    const pathname = blob.pathname || extractManagedBlobPathname(cleanUrl) || cleanUrl;
    const category = resolveCategoryFromBlobPathname(pathname);
    const uploadedAt =
      blob.uploadedAt instanceof Date
        ? blob.uploadedAt.toISOString()
        : new Date(blob.uploadedAt ?? 0).toISOString();

    totalListedBytes += size;
    const catStats = countsByCategory[category] ?? { count: 0, bytes: 0 };
    catStats.count += 1;
    catStats.bytes += size;
    countsByCategory[category] = catStats;

    const primarySources = Array.from(canonicalRefs.get(cleanUrl) ?? []);
    const secondarySources = Array.from(snapshotRefs.get(cleanUrl) ?? []);

    let classification: OrphanClassification;
    let justification: string;

    if (!dbAuditComplete) {
      classification = "INCONCLUSIVO";
      justification = `Consulta ao banco indisponível (${dbAuditError ?? "erro desconhecido"}); impossível comprovar ausência de referência.`;
    } else if (primarySources.length > 0) {
      classification = "ATIVO";
      justification = `Referenciado diretamente no banco (${primarySources.join(", ")}).`;
    } else if (secondarySources.length > 0) {
      classification = "POSSÍVEL ÓRFÃO";
      justification = `Sem referência canônica atual, mas ainda citado em snapshot histórico (${secondarySources.join(", ")}).`;
    } else if (category === "unknown") {
      classification = "INCONCLUSIVO";
      justification = "Objeto fora das categorias mapeadas do Hikari; requer inspeção manual.";
    } else {
      classification = "ÓRFÃO COMPROVADO";
      justification = "Nenhuma referência encontrada em tabelas ativas, arquivadas ou snapshots do banco.";
    }

    countsByClassification[classification] += 1;
    bytesByClassification[classification] += size;

    if (includeEntries) {
      entries.push({
        url: cleanUrl,
        pathname,
        category,
        size,
        uploadedAt,
        classification,
        referenceSources: [...primarySources, ...secondarySources],
        justification,
      });
    }
  }

  return {
    ok: dbAuditComplete,
    configured: true,
    deletionExecuted: false,
    generatedAt,
    ...(dbAuditError ? { error: dbAuditError } : {}),
    totalListedBlobs: listedBlobs.length,
    totalListedBytes,
    countsByClassification,
    bytesByClassification,
    countsByCategory,
    entries,
  };
}
