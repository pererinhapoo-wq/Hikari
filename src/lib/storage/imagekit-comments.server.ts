import crypto from "node:crypto";
import ImageKit from "imagekit";
import type { Sql } from "@/lib/db";
import { getCommentsSql } from "@/lib/comments-db";
import {
  detectMimeFromBytes,
  getExtensionFromMime,
  StorageConfigurationError,
  StorageValidationError,
} from "./image-storage";

export const IMAGEKIT_DIRECT_UPLOAD_URL =
  "https://upload.imagekit.io/api/v2/files/upload";
export const COMMENT_IMAGEKIT_FOLDER = "/hikari/comments";
export const COMMENT_IMAGE_MAX_BYTES = 10 * 1024 * 1024; // 10 MB
export const COMMENT_IMAGE_ALLOWED_MIME_TYPES = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
] as const;
export const COMMENT_IMAGEKIT_UPLOAD_CHECKS =
  '"file.size" <= 10485760 AND "file.mime" IN ["image/jpeg", "image/jpg", "image/png", "image/webp", "image/gif"]';

const COMMENT_UPLOAD_AUTH_TTL_SECONDS = 5 * 60;

export interface CommentsImageKitConfig {
  publicKey: string;
  privateKey: string;
  urlEndpoint: string;
}

export interface CommentImageUploadAuthPayload {
  authVersion: "v2";
  uploadUrl: string;
  token: string;
  expire: number;
  publicKey: string;
  urlEndpoint: string;
  folder: string;
  fileName: string;
  useUniqueFileName: "true";
  checks: string;
  maxSizeBytes: number;
  allowedMimeTypes: readonly string[];
}

export interface CommentImageOrphanCleanupResult {
  ok: boolean;
  deleted: boolean;
  skippedReferenced: boolean;
  skippedUnmanaged: boolean;
  reason?: string;
}

type CommentsSqlExecutor = Pick<Sql, "query">;

let cachedClientEntry: {
  cacheKey: string;
  config: CommentsImageKitConfig;
  client: ImageKit;
} | null = null;

function normalizeEndpointUrl(rawEndpoint: string): string {
  const trimmed = rawEndpoint.trim().replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new StorageConfigurationError(
      "IMAGEKIT_COMMENTS_URL_ENDPOINT inválido nas variáveis de ambiente.",
      503,
    );
  }
  if (parsed.protocol !== "https:") {
    throw new StorageConfigurationError(
      "IMAGEKIT_COMMENTS_URL_ENDPOINT deve usar HTTPS.",
      503,
    );
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
}

export function getCommentsImageKitConfig(
  env: Record<string, string | undefined> = process.env,
): CommentsImageKitConfig {
  const publicKey = env.IMAGEKIT_COMMENTS_PUBLIC_KEY?.trim();
  const privateKey = env.IMAGEKIT_COMMENTS_PRIVATE_KEY?.trim();
  const rawEndpoint = env.IMAGEKIT_COMMENTS_URL_ENDPOINT?.trim();

  if (!publicKey || !privateKey || !rawEndpoint) {
    throw new StorageConfigurationError(
      "ImageKit de comentários não configurado. Defina IMAGEKIT_COMMENTS_PUBLIC_KEY, IMAGEKIT_COMMENTS_PRIVATE_KEY e IMAGEKIT_COMMENTS_URL_ENDPOINT nas variáveis de ambiente.",
      503,
    );
  }

  const urlEndpoint = normalizeEndpointUrl(rawEndpoint);
  return {
    publicKey,
    privateKey,
    urlEndpoint,
  };
}

export function getCommentsImageKitClient(
  env: Record<string, string | undefined> = process.env,
): { client: ImageKit; config: CommentsImageKitConfig } {
  const config = getCommentsImageKitConfig(env);
  const cacheKey = `${config.publicKey}|${config.privateKey}|${config.urlEndpoint}`;

  if (cachedClientEntry && cachedClientEntry.cacheKey === cacheKey) {
    return {
      client: cachedClientEntry.client,
      config: cachedClientEntry.config,
    };
  }

  const client = new ImageKit({
    publicKey: config.publicKey,
    privateKey: config.privateKey,
    urlEndpoint: config.urlEndpoint,
  });

  cachedClientEntry = {
    cacheKey,
    config,
    client,
  };

  return { client, config };
}

function normalizeMimeFromExtension(filename?: string): string | null {
  if (!filename) return null;
  const ext = filename.split(".").pop()?.toLowerCase()?.trim();
  switch (ext) {
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "png":
      return "image/png";
    case "webp":
      return "image/webp";
    case "gif":
      return "image/gif";
    default:
      return null;
  }
}

export function sanitizeCommentActorPrefix(actorId?: string): string {
  const clean = (actorId || "anon").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32);
  return clean || "anon";
}

export function buildSafeCommentImageFileName(
  actorId: string,
  originalFilename?: string,
  mimeType?: string,
): string {
  const actorPrefix = sanitizeCommentActorPrefix(actorId);
  const timestamp = Date.now();
  const random = crypto.randomUUID().slice(0, 8);

  const mimeExt = mimeType ? getExtensionFromMime(mimeType) : "bin";
  let ext = mimeExt !== "bin" ? mimeExt : "jpg";

  if (mimeExt === "bin" && originalFilename) {
    const rawExt = originalFilename.split(".").pop()?.toLowerCase()?.trim() || "";
    if (["jpg", "jpeg", "png", "webp", "gif"].includes(rawExt)) {
      ext = rawExt === "jpeg" ? "jpg" : rawExt;
    }
  }

  return `${actorPrefix}-${timestamp}-${random}.${ext}`;
}

export function validateCommentImageUploadMetadata(params: {
  filename?: unknown;
  mimeType?: unknown;
  sizeBytes?: unknown;
}): { filename: string; mimeType: string; sizeBytes: number } {
  const filename =
    typeof params.filename === "string" && params.filename.trim()
      ? params.filename.trim().slice(0, 120)
      : "comment-image.jpg";

  const rawMime =
    typeof params.mimeType === "string" ? params.mimeType.trim().toLowerCase() : "";
  const resolvedMime =
    rawMime === "image/jpg"
      ? "image/jpeg"
      : rawMime || normalizeMimeFromExtension(filename) || "";

  if (
    !resolvedMime ||
    !(COMMENT_IMAGE_ALLOWED_MIME_TYPES as readonly string[]).includes(resolvedMime)
  ) {
    throw new StorageValidationError(
      "Formato de arquivo não permitido para comentários. Escolha JPEG, PNG, WebP ou GIF.",
      415,
    );
  }

  const sizeBytes =
    typeof params.sizeBytes === "number"
      ? params.sizeBytes
      : typeof params.sizeBytes === "string" && params.sizeBytes.trim()
        ? Number(params.sizeBytes)
        : NaN;

  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) {
    throw new StorageValidationError(
      "Informe um tamanho válido de arquivo para envio.",
      400,
    );
  }

  if (sizeBytes > COMMENT_IMAGE_MAX_BYTES) {
    const sentMb = (sizeBytes / (1024 * 1024)).toFixed(2);
    throw new StorageValidationError(
      `O arquivo excede o limite de 10.0 MB para comentários (tamanho enviado: ${sentMb} MB).`,
      413,
    );
  }

  return {
    filename,
    mimeType: resolvedMime,
    sizeBytes: Math.floor(sizeBytes),
  };
}

function signImageKitUploadV2Jwt(params: {
  publicKey: string;
  privateKey: string;
  uploadPayload: Record<string, string>;
  ttlSeconds: number;
}): { token: string; iat: number; exp: number } {
  const iat = Math.floor(Date.now() / 1000);
  const clampedTtl = Math.max(30, Math.min(3500, Math.floor(params.ttlSeconds)));
  const exp = iat + clampedTtl;

  const header = {
    alg: "HS256",
    typ: "JWT",
    kid: params.publicKey,
  };

  const payload = {
    ...params.uploadPayload,
    iat,
    exp,
  };

  const encodedHeader = Buffer.from(JSON.stringify(header), "utf8").toString(
    "base64url",
  );
  const encodedPayload = Buffer.from(JSON.stringify(payload), "utf8").toString(
    "base64url",
  );
  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const signature = crypto
    .createHmac("sha256", params.privateKey)
    .update(signingInput)
    .digest("base64url");

  return {
    token: `${signingInput}.${signature}`,
    iat,
    exp,
  };
}

export function createCommentImageUploadAuth(params: {
  actorId: string;
  filename?: unknown;
  mimeType?: unknown;
  sizeBytes?: unknown;
  client?: ImageKit;
  config?: CommentsImageKitConfig;
}): CommentImageUploadAuthPayload {
  const validated = validateCommentImageUploadMetadata({
    filename: params.filename,
    mimeType: params.mimeType,
    sizeBytes: params.sizeBytes,
  });

  const resolvedConfig = params.config ?? getCommentsImageKitConfig();
  const fileName = buildSafeCommentImageFileName(
    params.actorId,
    validated.filename,
    validated.mimeType,
  );
  const useUniqueFileName = "true" as const;

  const { token, exp } = signImageKitUploadV2Jwt({
    publicKey: resolvedConfig.publicKey,
    privateKey: resolvedConfig.privateKey,
    uploadPayload: {
      fileName,
      folder: COMMENT_IMAGEKIT_FOLDER,
      useUniqueFileName,
      checks: COMMENT_IMAGEKIT_UPLOAD_CHECKS,
    },
    ttlSeconds: COMMENT_UPLOAD_AUTH_TTL_SECONDS,
  });

  return {
    authVersion: "v2",
    uploadUrl: IMAGEKIT_DIRECT_UPLOAD_URL,
    token,
    expire: exp,
    publicKey: resolvedConfig.publicKey,
    urlEndpoint: resolvedConfig.urlEndpoint,
    folder: COMMENT_IMAGEKIT_FOLDER,
    fileName,
    useUniqueFileName,
    checks: COMMENT_IMAGEKIT_UPLOAD_CHECKS,
    maxSizeBytes: COMMENT_IMAGE_MAX_BYTES,
    allowedMimeTypes: [...COMMENT_IMAGE_ALLOWED_MIME_TYPES],
  };
}

export async function uploadCommentImageBufferToImageKit(params: {
  file: Blob | File | Buffer;
  actorId: string;
  filename?: string;
  client?: ImageKit;
}): Promise<{
  url: string;
  fileId: string;
  pathname: string;
  contentType: string;
  size: number;
}> {
  const { file, actorId, filename } = params;

  let buffer: Buffer;
  if (Buffer.isBuffer(file)) {
    buffer = file;
  } else if (file instanceof Blob) {
    buffer = Buffer.from(await file.arrayBuffer());
  } else {
    throw new StorageValidationError("Formato de arquivo não reconhecido.", 400);
  }

  const size = buffer.length;
  if (size === 0) {
    throw new StorageValidationError("O arquivo enviado está vazio.", 400);
  }

  if (size > COMMENT_IMAGE_MAX_BYTES) {
    const sentMb = (size / (1024 * 1024)).toFixed(2);
    throw new StorageValidationError(
      `O arquivo excede o limite de 10.0 MB para comentários (tamanho enviado: ${sentMb} MB).`,
      413,
    );
  }

  const detectedMime = detectMimeFromBytes(buffer);
  if (
    !detectedMime ||
    !(COMMENT_IMAGE_ALLOWED_MIME_TYPES as readonly string[]).includes(detectedMime)
  ) {
    throw new StorageValidationError(
      "Tipo de arquivo inválido. Apenas imagens reais (JPEG, PNG, WebP ou GIF) são permitidas.",
      415,
    );
  }

  const resolvedClient = params.client ?? getCommentsImageKitClient().client;
  const resolvedFilename =
    filename || (file instanceof File ? file.name : `comment.${getExtensionFromMime(detectedMime)}`);
  const safeFileName = buildSafeCommentImageFileName(
    actorId,
    resolvedFilename,
    detectedMime,
  );

  try {
    const result = await resolvedClient.upload({
      file: buffer,
      fileName: safeFileName,
      folder: COMMENT_IMAGEKIT_FOLDER,
      useUniqueFileName: true,
    });

    if (!result || typeof result.url !== "string" || !result.url.trim()) {
      throw new Error(
        "O ImageKit de comentários não retornou uma URL válida para o arquivo enviado.",
      );
    }

    return {
      url: result.url,
      fileId: result.fileId,
      pathname: result.filePath,
      contentType: detectedMime,
      size,
    };
  } catch (err) {
    if (err instanceof StorageValidationError || err instanceof StorageConfigurationError) {
      throw err;
    }
    throw new Error(
      `Falha no upload de comentário para o ImageKit: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
}

export function isManagedCommentsImageKitUrl(
  url: string | null | undefined,
  urlEndpoint?: string,
): boolean {
  if (!url || typeof url !== "string") return false;
  const trimmed = url.trim();
  if (!trimmed || trimmed.includes("..") || trimmed.includes("\\")) return false;

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password || parsed.port) return false;

    const configuredEndpoint =
      urlEndpoint?.trim() || process.env.IMAGEKIT_COMMENTS_URL_ENDPOINT?.trim();

    if (configuredEndpoint) {
      const endpointUrl = new URL(normalizeEndpointUrl(configuredEndpoint));
      if (parsed.origin !== endpointUrl.origin) return false;
      const endpointPrefix = endpointUrl.pathname.replace(/\/+$/, "");
      const expectedPrefix = `${endpointPrefix}${COMMENT_IMAGEKIT_FOLDER}/`;
      return (
        parsed.pathname.startsWith(expectedPrefix) &&
        parsed.pathname.length > expectedPrefix.length
      );
    }

    const fallbackPrefix = `/hikaricomments${COMMENT_IMAGEKIT_FOLDER}/`;
    return (
      parsed.hostname.toLowerCase() === "ik.imagekit.io" &&
      parsed.pathname.startsWith(fallbackPrefix) &&
      parsed.pathname.length > fallbackPrefix.length
    );
  } catch {
    return false;
  }
}

export function isAllowedCommentImageUrl(
  url: string | null | undefined,
  options?: { commentsImageKitEndpoint?: string },
): boolean {
  if (!url || typeof url !== "string") return false;
  const trimmed = url.trim();
  if (!trimmed || trimmed.length > 2000) return false;
  if (trimmed.includes("..") || trimmed.includes("\\")) return false;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }

  if (parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password || parsed.port) return false;

  const host = parsed.hostname.toLowerCase();
  const pathname = parsed.pathname;

  if (!pathname || pathname === "/") return false;

  // 1. Nova conta ImageKit exclusiva de comentários (/hikari/comments/)
  if (isManagedCommentsImageKitUrl(trimmed, options?.commentsImageKitEndpoint)) {
    return true;
  }

  // 2. URLs legadas do Vercel Blob (apenas pasta de comentários)
  if (
    (host === "blob.vercel-storage.com" ||
      host.endsWith(".blob.vercel-storage.com")) &&
    pathname.startsWith(`${COMMENT_IMAGEKIT_FOLDER}/`) &&
    pathname.length > `${COMMENT_IMAGEKIT_FOLDER}/`.length
  ) {
    return true;
  }

  // 3. URLs de mídia KLIPY (exclui api.klipy.com)
  if (
    (host === "klipy.com" || host.endsWith(".klipy.com")) &&
    host !== "api.klipy.com"
  ) {
    return true;
  }

  // 4. URLs de mídia GIPHY (exclui api.giphy.com)
  if (host === "i.giphy.com" || /^media\d*\.giphy\.com$/.test(host)) {
    return true;
  }

  return false;
}

export async function cleanupOrphanCommentImageKitUpload(params: {
  actorId: string;
  isAdmin?: boolean;
  fileId?: unknown;
  url?: unknown;
  commentsSql?: CommentsSqlExecutor;
  client?: ImageKit;
  config?: CommentsImageKitConfig;
}): Promise<CommentImageOrphanCleanupResult> {
  const fileId =
    typeof params.fileId === "string" ? params.fileId.trim() : "";
  const url = typeof params.url === "string" ? params.url.trim() : "";

  if (!fileId || !/^[a-zA-Z0-9_-]{8,128}$/.test(fileId)) {
    return {
      ok: true,
      deleted: false,
      skippedReferenced: false,
      skippedUnmanaged: true,
      reason: "invalid_file_id",
    };
  }

  let client: ImageKit;
  let config: CommentsImageKitConfig;
  try {
    if (params.client && params.config) {
      client = params.client;
      config = params.config;
    } else {
      const resolved = getCommentsImageKitClient();
      client = resolved.client;
      config = resolved.config;
    }
  } catch {
    return {
      ok: true,
      deleted: false,
      skippedReferenced: false,
      skippedUnmanaged: true,
      reason: "not_configured",
    };
  }

  if (url && !isManagedCommentsImageKitUrl(url, config.urlEndpoint)) {
    return {
      ok: true,
      deleted: false,
      skippedReferenced: false,
      skippedUnmanaged: true,
      reason: "unmanaged_url",
    };
  }

  let fileDetails: {
    fileId?: string;
    name?: string;
    filePath?: string;
    url?: string;
  };
  try {
    fileDetails = await client.getFileDetails(fileId);
  } catch {
    return {
      ok: true,
      deleted: false,
      skippedReferenced: false,
      skippedUnmanaged: true,
      reason: "file_not_found",
    };
  }

  const resolvedFilePath =
    typeof fileDetails?.filePath === "string" ? fileDetails.filePath : "";
  const resolvedName =
    typeof fileDetails?.name === "string" ? fileDetails.name : "";
  const resolvedUrl =
    typeof fileDetails?.url === "string" ? fileDetails.url.trim() : url;

  if (
    !resolvedFilePath.startsWith(`${COMMENT_IMAGEKIT_FOLDER}/`) ||
    (resolvedUrl && !isManagedCommentsImageKitUrl(resolvedUrl, config.urlEndpoint))
  ) {
    return {
      ok: true,
      deleted: false,
      skippedReferenced: false,
      skippedUnmanaged: true,
      reason: "outside_comments_folder",
    };
  }

  const actorPrefix = `${sanitizeCommentActorPrefix(params.actorId)}-`;
  if (!params.isAdmin && !resolvedName.startsWith(actorPrefix)) {
    return {
      ok: false,
      deleted: false,
      skippedReferenced: false,
      skippedUnmanaged: true,
      reason: "forbidden_owner",
    };
  }

  // Fail-closed: verificar no COMMENTS DB se algum comentário referencia esta URL antes de excluir.
  const urlsToCheck = Array.from(
    new Set(
      [url, resolvedUrl]
        .map((candidate) => candidate.trim())
        .filter(Boolean)
        .map((candidate) => candidate.split("?")[0]),
    ),
  );

  if (urlsToCheck.length > 0) {
    try {
      const commentsSql = params.commentsSql ?? (await getCommentsSql());
      for (const baseUrl of urlsToCheck) {
        const result = await commentsSql.query(
          `
            select 1
            from "comment"
            where "imageUrl" = $1
               or "imageUrl" like $2
            limit 1
          `,
          [baseUrl, `${baseUrl}?%`],
        );
        const rows = Array.isArray(result)
          ? result
          : ((result as { rows?: unknown[] } | null)?.rows ?? []);
        if (rows.length > 0) {
          return {
            ok: true,
            deleted: false,
            skippedReferenced: true,
            skippedUnmanaged: false,
            reason: "referenced_by_comment",
          };
        }
      }
    } catch {
      return {
        ok: false,
        deleted: false,
        skippedReferenced: false,
        skippedUnmanaged: false,
        reason: "db_check_failed",
      };
    }
  }

  try {
    await client.deleteFile(fileId);
    return {
      ok: true,
      deleted: true,
      skippedReferenced: false,
      skippedUnmanaged: false,
    };
  } catch {
    return {
      ok: false,
      deleted: false,
      skippedReferenced: false,
      skippedUnmanaged: false,
      reason: "delete_failed",
    };
  }
}
