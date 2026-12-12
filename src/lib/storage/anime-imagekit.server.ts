import ImageKit from "imagekit";
import { StorageConfigurationError } from "./image-storage";

let animeImageKitInstance: ImageKit | null = null;

export const ANIME_COVER_FOLDER = "hikari/anime/covers";
export const ANIME_BANNER_FOLDER = "hikari/anime/banners";

export function getAnimeImageKitClient(): ImageKit {
  if (animeImageKitInstance) return animeImageKitInstance;

  const publicKey = process.env.HIKARI_ANIME_IMAGEKIT_PUBLIC_KEY?.trim();
  const privateKey = process.env.HIKARI_ANIME_IMAGEKIT_PRIVATE_KEY?.trim();
  const urlEndpoint = process.env.HIKARI_ANIME_IMAGEKIT_URL_ENDPOINT?.trim();

  if (!publicKey || !privateKey || !urlEndpoint) {
    throw new StorageConfigurationError(
      "ImageKit de animes não configurado. Defina HIKARI_ANIME_IMAGEKIT_PUBLIC_KEY, HIKARI_ANIME_IMAGEKIT_PRIVATE_KEY e HIKARI_ANIME_IMAGEKIT_URL_ENDPOINT nas variáveis de ambiente.",
      503,
    );
  }

  animeImageKitInstance = new ImageKit({
    publicKey,
    privateKey,
    urlEndpoint,
  });

  return animeImageKitInstance;
}
