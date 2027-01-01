import { StorageConfigurationError } from "./image-storage";

export interface ImageKitUploadOptions {
  buffer: Buffer;
  fileName: string;
  folder: string;
}

export interface ImageKitUploadResult {
  url: string;
  fileId: string;
  filePath: string;
}

interface ImageKitApiUploadResult {
  url?: string;
  fileId?: string;
  filePath?: string;
  message?: string;
}

function getImageKitPrivateKey(): string {
  const privateKey = process.env.IMAGEKIT_PRIVATE_KEY?.trim();
  const publicKey = process.env.IMAGEKIT_PUBLIC_KEY?.trim();
  const urlEndpoint = process.env.IMAGEKIT_URL_ENDPOINT?.trim();

  if (!publicKey || !privateKey || !urlEndpoint) {
    throw new StorageConfigurationError(
      "ImageKit não configurado. Defina IMAGEKIT_PUBLIC_KEY, IMAGEKIT_PRIVATE_KEY e IMAGEKIT_URL_ENDPOINT nas variáveis de ambiente.",
      503,
    );
  }

  return privateKey;
}

export async function uploadToImageKit(
  options: ImageKitUploadOptions,
): Promise<ImageKitUploadResult> {
  const { buffer, fileName, folder } = options;
  const privateKey = getImageKitPrivateKey();

  try {
    // Cloudflare Workers não aceita Node Readable/Stream como Request body.
    // Envia os bytes validados usando Blob + FormData nativos do runtime.
    const extension = fileName.split(".").pop()?.toLowerCase();
    const mimeType =
      extension === "gif"
        ? "image/gif"
        : extension === "png"
          ? "image/png"
          : extension === "webp"
            ? "image/webp"
            : "image/jpeg";
    const fileBlob = new Blob([Uint8Array.from(buffer)], { type: mimeType });
    const formData = new FormData();
    formData.append("file", fileBlob, fileName);
    formData.append("fileName", fileName);
    formData.append("folder", folder);
    formData.append("useUniqueFileName", "true");

    const response = await fetch("https://upload.imagekit.io/api/v1/files/upload", {
      method: "POST",
      headers: {
        Authorization: `Basic ${btoa(`${privateKey}:`)}`,
      },
      body: formData,
    });

    const responseBody = (await response.json().catch(() => null)) as ImageKitApiUploadResult | null;
    if (!response.ok) {
      throw new Error(
        responseBody?.message || `ImageKit respondeu com HTTP ${response.status}.`,
      );
    }

    if (!responseBody?.url || !responseBody.fileId || !responseBody.filePath) {
      throw new Error("O ImageKit não retornou os dados esperados do arquivo enviado.");
    }

    return {
      url: responseBody.url,
      fileId: responseBody.fileId,
      filePath: responseBody.filePath,
    };
  } catch (err) {
    throw new Error(
      `Falha no upload para o ImageKit: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
