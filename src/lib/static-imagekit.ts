/**
 * Utilitário centralizado para resolução de URLs de ativos estáticos hospedados no ImageKit.
 * Produção utiliza exclusivamente o ImageKit CDN.
 * Em desenvolvimento/preview, suporta endpoint configurado com fallback seguro.
 */

export const STATIC_IMAGEKIT_ENDPOINT = 
  (typeof window !== 'undefined'
    ? (import.meta.env.VITE_HIKARI_STATIC_IMAGEKIT_URL_ENDPOINT || 'https://ik.imagekit.io/hikari')
    : (process.env.HIKARI_STATIC_IMAGEKIT_URL_ENDPOINT || process.env.VITE_HIKARI_STATIC_IMAGEKIT_URL_ENDPOINT || 'https://ik.imagekit.io/hikari'));

export function getStaticAssetUrl(relativePath: string): string {
  const clean = relativePath.startsWith('/') ? relativePath.slice(1) : relativePath;
  const pathWithoutAssets = clean.replace(/^assets\//, '');
  return `${STATIC_IMAGEKIT_ENDPOINT.replace(/\/$/, '')}/hikari/static/${pathWithoutAssets}`;
}

export function getAnimeLogoUrl(filenameOrPath: string): string {
  const clean = filenameOrPath.startsWith('/') ? filenameOrPath.slice(1) : filenameOrPath;
  const filename = clean.replace(/^assets\/anime-logos\//, '').replace(/^home-banner\//, '');
  return `${STATIC_IMAGEKIT_ENDPOINT.replace(/\/$/, '')}/hikari/static/home-banner/${filename}`;
}

export function getBadgeUrl(badgeName: string): string {
  const clean = badgeName.startsWith('/') ? badgeName.slice(1) : badgeName;
  const filename = clean.replace(/^assets\/badges\//, '').replace(/^badges\//, '');
  return `${STATIC_IMAGEKIT_ENDPOINT.replace(/\/$/, '')}/hikari/static/badges/${filename}`;
}
