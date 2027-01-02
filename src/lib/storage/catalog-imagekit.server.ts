import { StorageConfigurationError } from "./image-storage";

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
    throw new StorageConfigurationError(
      "ImageKit do catálogo não configurado. Defina IMAGEKIT_CATALOG_PUBLIC_KEY, IMAGEKIT_CATALOG_PRIVATE_KEY e IMAGEKIT_CATALOG_URL_ENDPOINT.",
      503,
    );
  }

  let endpoint: URL;
  try {
    endpoint = new URL(urlEndpoint);
  } catch {
    throw new StorageConfigurationError("IMAGEKIT_CATALOG_URL_ENDPOINT inválido.", 503);
  }
  if (endpoint.protocol !== "https:" || !(endpoint.hostname === "imagekit.io" || endpoint.hostname.endsWith(".imagekit.io"))) {
    throw new StorageConfigurationError("IMAGEKIT_CATALOG_URL_ENDPOINT deve ser um endpoint HTTPS do ImageKit.", 503);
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
    return url.protocol === "https:" && isKitsuHost && !url.username && !url.password;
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
 * É chamada somente pelo fluxo autenticado de gravação do Admin; nunca pelo site público.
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
  const sourceResponse = await fetch(cleanUrl, {
    method: "GET",
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
    headers: { Accept: "image/avif,image/webp,image/png,image/jpeg,image/gif" },
  });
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
