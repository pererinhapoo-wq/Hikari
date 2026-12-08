import ImageKit from "imagekit";
import { StorageConfigurationError } from "./image-storage";

let imagekitInstance: ImageKit | null = null;

export function getImageKitClient(): ImageKit {
  if (imagekitInstance) return imagekitInstance;

  const publicKey = process.env.IMAGEKIT_PUBLIC_KEY?.trim();
  const privateKey = process.env.IMAGEKIT_PRIVATE_KEY?.trim();
  const urlEndpoint = process.env.IMAGEKIT_URL_ENDPOINT?.trim();

  if (!publicKey || !privateKey || !urlEndpoint) {
    throw new StorageConfigurationError(
      "ImageKit não configurado. Defina IMAGEKIT_PUBLIC_KEY, IMAGEKIT_PRIVATE_KEY e IMAGEKIT_URL_ENDPOINT nas variáveis de ambiente.",
      503,
    );
  }

  imagekitInstance = new ImageKit({
    publicKey,
    privateKey,
    urlEndpoint,
  });

  return imagekitInstance;
}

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

export async function uploadToImageKit(
  options: ImageKitUploadOptions,
): Promise<ImageKitUploadResult> {
  const client = getImageKitClient();
  const { buffer, fileName, folder } = options;

  try {
    const result = await client.upload({
      file: buffer,
      fileName,
      folder,
      useUniqueFileName: true,
    });
    if (!result || !result.url) {
      throw new Error("O ImageKit não retornou uma URL válida para o arquivo enviado.");
    }
    return {
      url: result.url,
      fileId: result.fileId,
      filePath: result.filePath,
    };
  } catch (err) {
    throw new Error(`Falha no upload para o ImageKit: ${err instanceof Error ? err.message : String(err)}`);
  }
}
