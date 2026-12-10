import { getImageKitClient } from "@/lib/storage/imagekit.server";
import {
  STUDIO_IMAGEKIT_FOLDER,
  resolveStudioEntry,
  type StudioRegistryEntry,
} from "@/lib/studio-registry";

export interface UploadStudioProfileImageOptions {
  studioIdentifier: string | number;
  webpBuffer: Buffer;
  imageOrigin: string;
  requireRegistryAuthorization?: boolean;
}

export interface UploadStudioProfileImageResult {
  anilistId: number;
  canonicalName: string;
  imageKitPath: string;
  url: string;
  fileId: string;
  imageOrigin: string;
}

/**
 * Faz upload de uma imagem quadrada (.webp) de perfil oficial de estúdio para
 * `hikari/studios/{anilistId}.webp` no ImageKit.
 *
 * Por padrão exige que o estúdio esteja registrado com `authorizationStatus === "authorized"`
 * para impedir que arquivos sem comprovação de origem/autorização sejam hospedados.
 */
export async function uploadOfficialStudioProfileToImageKit(
  options: UploadStudioProfileImageOptions,
): Promise<UploadStudioProfileImageResult> {
  const entry: StudioRegistryEntry | null = resolveStudioEntry(
    options.studioIdentifier,
  );
  if (!entry) {
    throw new Error(
      `Estúdio "${String(options.studioIdentifier)}" não encontrado no registro canônico da AniList.`,
    );
  }

  const requireAuth = options.requireRegistryAuthorization !== false;
  if (requireAuth && entry.source.authorizationStatus !== "authorized") {
    throw new Error(
      `Upload bloqueado para "${entry.canonicalName}" (AniList #${entry.anilistId}): autorização de reutilização ainda não comprovada (${entry.source.authorizationStatus}).`,
    );
  }

  if (!options.imageOrigin?.trim()) {
    throw new Error(
      "Informe a origem verificável da imagem oficial antes de hospedá-la no ImageKit.",
    );
  }

  const client = getImageKitClient();
  const fileName = `${entry.anilistId}.webp`;
  const result = await client.upload({
    file: options.webpBuffer,
    fileName,
    folder: `/${STUDIO_IMAGEKIT_FOLDER}`,
    useUniqueFileName: false,
    overwriteFile: true,
    tags: [
      "hikari",
      "studio",
      "official-profile",
      `anilist-${entry.anilistId}`,
    ],
  });

  if (!result?.url) {
    throw new Error(
      "O ImageKit não retornou uma URL válida ao enviar a imagem do estúdio.",
    );
  }

  return {
    anilistId: entry.anilistId,
    canonicalName: entry.canonicalName,
    imageKitPath: entry.imageKitPath,
    url: result.url,
    fileId: result.fileId,
    imageOrigin: options.imageOrigin.trim(),
  };
}
