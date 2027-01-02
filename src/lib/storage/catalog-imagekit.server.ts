import { getHikariAdminSql } from "@/lib/hikari-admin-db.server";

const CATALOG_COVER_FOLDER = "hikari/catalog/anime/covers";
const CATALOG_BANNER_FOLDER = "hikari/catalog/anime/banners";
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const IMAGEKIT_UPLOAD_URL = "https://upload.imagekit.io/api/v1/files/upload";

type CatalogImageKind = "cover" | "banner";

interface ImageKitUploadResponse {
  url?: string;
  fileId?: string;
  filePath?: string;
  message?: string;
}

function getCatalogImageKitConfig() {
  const publicKey = process.env.IMAGEKIT_CATALOG_PUBLIC_KEY?.trim();
  const privateKey = process.env.IMAGEKIT_CATALOG_PRIVATE_KEY?.trim();
  const urlEndpoint = process.env.IMAGEKIT_CATALOG_URL_ENDPOINT?.trim();

  if (!publicKey || !privateKey || !urlEndpoint) {
    throw new Error(
      "ImageKit do catálogo não configurado. Defina IMAGEKIT_CATALOG_PUBLIC_KEY, IMAGEKIT_CATALOG_PRIVATE_KEY e IMAGEKIT_CATALOG_URL_ENDPOINT.",
    );
  }

  let endpoint: URL;
  try {
    endpoint = new URL(urlEndpoint);
  } catch {
    throw new Error("IMAGEKIT_CATALOG_URL_ENDPOINT inválido.");
  }
  if (endpoint.protocol !== "https:" || !(endpoint.hostname === "imagekit.io" || endpoint.hostname.endsWith(".imagekit.io"))) {
    throw new Error("IMAGEKIT_CATALOG_URL_ENDPOINT deve ser um endpoint HTTPS do ImageKit.");
  }

  return { publicKey, privateKey, urlEndpoint: endpoint.origin };
}

function isAllowedKitsuImageUrl(value: string): boolean {
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    const isKitsuHost =
      host === "kitsu.io" ||
      host.endsWith(".kitsu.io") ||
      host === "kitsu.app" ||
      host.endsWith(".kitsu.app");
    const isKitsuSignedMediaHost =
      host === "kitsu-production-media.s3.us-west-002.backblazeb2.com";
    return (
      url.protocol === "https:" &&
      (isKitsuHost || isKitsuSignedMediaHost) &&
      !url.username &&
      !url.password
    );
  } catch {
    return false;
  }
}

function imageExtension(contentType: string): string | null {
  const normalized = contentType.split(";")[0]?.trim().toLowerCase();
  switch (normalized) {
    case "image/jpeg":
    case "image/jpg":
      return "jpg";
    case "image/png":
      return "png";
    case "image/webp":
      return "webp";
    case "image/gif":
      return "gif";
    case "image/avif":
      return "avif";
    default:
      return null;
  }
}

/**
 * Transfere uma imagem hospedada no Kitsu para a conta exclusiva do catálogo.
 * Executada somente no servidor TanStack Start; nunca pelo navegador.
 */
export async function persistKitsuCatalogImage(
  sourceUrl: string | null | undefined,
  kitsuId: number,
  kind: CatalogImageKind,
): Promise<string | null | undefined> {
  if (typeof sourceUrl !== "string" || !sourceUrl.trim()) return sourceUrl;
  const cleanUrl = sourceUrl.trim();
  if (!isAllowedKitsuImageUrl(cleanUrl)) return cleanUrl;

  const { privateKey } = getCatalogImageKitConfig();

  // Cloudflare Workers não aceita redirect: "error" sem a flag
  // fetch_redirect_error. Seguimos redirects manualmente e validamos cada
  // destino para manter a transferência restrita aos hosts do Kitsu.
  let currentImageUrl = cleanUrl;
  let sourceResponse: Response | undefined;
  for (let redirectCount = 0; redirectCount <= 3; redirectCount += 1) {
    const response = await fetch(currentImageUrl, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
      headers: { Accept: "image/avif,image/webp,image/png,image/jpeg,image/gif" },
    });

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      if (redirectCount === 3) {
        throw new Error("O Kitsu excedeu o limite de redirecionamentos da imagem.");
      }
      const location = response.headers.get("location");
      if (!location) {
        throw new Error("O Kitsu retornou um redirecionamento sem destino.");
      }

      let nextUrl: string;
      try {
        nextUrl = new URL(location, currentImageUrl).toString();
      } catch {
        throw new Error("O Kitsu retornou um destino de redirecionamento inválido.");
      }
      if (!isAllowedKitsuImageUrl(nextUrl)) {
        throw new Error("O Kitsu tentou redirecionar a imagem para um host não permitido.");
      }
      currentImageUrl = nextUrl;
      continue;
    }

    sourceResponse = response;
    break;
  }

  if (!sourceResponse) {
    throw new Error("Não foi possível obter a imagem do Kitsu após os redirecionamentos.");
  }
  if (!sourceResponse.ok) {
    throw new Error(`Não foi possível baixar a imagem do Kitsu (HTTP ${sourceResponse.status}).`);
  }

  const contentLength = Number(sourceResponse.headers.get("content-length") || 0);
  if (contentLength > MAX_IMAGE_BYTES) {
    throw new Error("A imagem do Kitsu ultrapassa o limite de 8 MB.");
  }

  const contentType = sourceResponse.headers.get("content-type") || "";
  const extension = imageExtension(contentType);
  if (!extension) {
    throw new Error("O Kitsu retornou um formato de imagem não permitido.");
  }

  const bytes = new Uint8Array(await sourceResponse.arrayBuffer());
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_IMAGE_BYTES) {
    throw new Error("A imagem do Kitsu está vazia ou ultrapassa o limite de 8 MB.");
  }

  const fileName = `kitsu-${kitsuId}-${kind}.${extension}`;
  const folder = kind === "cover" ? CATALOG_COVER_FOLDER : CATALOG_BANNER_FOLDER;
  const formData = new FormData();
  formData.append("file", new Blob([bytes], { type: contentType.split(";")[0] }), fileName);
  formData.append("fileName", fileName);
  formData.append("folder", folder);
  formData.append("useUniqueFileName", "true");

  const uploadResponse = await fetch(IMAGEKIT_UPLOAD_URL, {
    method: "POST",
    headers: { Authorization: `Basic ${btoa(`${privateKey}:`)}` },
    body: formData,
    signal: AbortSignal.timeout(20_000),
  });
  const result = (await uploadResponse.json().catch(() => null)) as ImageKitUploadResponse | null;
  if (!uploadResponse.ok || !result?.url) {
    throw new Error(
      result?.message || `O ImageKit recusou o upload da imagem (HTTP ${uploadResponse.status}).`,
    );
  }

  const uploadedUrl = new URL(result.url);
  if (uploadedUrl.protocol !== "https:" || !(uploadedUrl.hostname === "imagekit.io" || uploadedUrl.hostname.endsWith(".imagekit.io"))) {
    throw new Error("O ImageKit retornou uma URL de imagem inválida.");
  }
  return result.url;
}

/**
 * Persiste URLs temporárias assinadas do Kitsu uma única vez no ImageKit
 * exclusivo do catálogo e guarda o endereço durável no cache PostgreSQL Admin.
 */
export async function persistKitsuTemporaryCatalogImage(
  sourceUrl: string | null | undefined,
  kitsuId: number,
  kind: CatalogImageKind,
): Promise<string | null | undefined> {
  if (typeof sourceUrl !== "string" || !sourceUrl.trim()) return sourceUrl;
  const cleanUrl = sourceUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(cleanUrl);
  } catch {
    return cleanUrl;
  }
  if (!parsed.searchParams.has("X-Amz-Signature")) return cleanUrl;
  if (!Number.isSafeInteger(kitsuId) || kitsuId <= 0) {
    throw new Error("Kitsu ID inválido para persistir a imagem.");
  }

  const cacheKey = `imagekit:catalog:kitsu:${kitsuId}:${kind}`;
  const sql = await getHikariAdminSql();
  const [cached] = await sql.query<{ payload: { url?: string } | null }>(
    `SELECT "payload" FROM "hikari_kitsu_api_cache"
     WHERE "cache_key" = $1 LIMIT 1`,
    [cacheKey],
  );
  const cachedUrl = cached?.payload?.url?.trim();
  if (cachedUrl) return cachedUrl;

  const uploadedUrl = await persistKitsuCatalogImage(cleanUrl, kitsuId, kind);
  if (!uploadedUrl || uploadedUrl === cleanUrl) return uploadedUrl;

  await sql.query(
    `INSERT INTO "hikari_kitsu_api_cache"
       ("cache_key", "payload", "fetched_at", "created_at", "updated_at")
     VALUES ($1, $2::jsonb, NOW(), NOW(), NOW())
     ON CONFLICT ("cache_key") DO UPDATE SET
       "payload" = EXCLUDED."payload",
       "fetched_at" = NOW(),
       "updated_at" = NOW()`,
    [cacheKey, JSON.stringify({ url: uploadedUrl })],
  );
  return uploadedUrl;
}
