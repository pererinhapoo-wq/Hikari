export const EXTERNAL_ANILIST_DISABLED_MESSAGE =
  "Consumo externo da API do AniList desativado por configuração (ANILIST_EXTERNAL_ENABLED=false).";

export function isExternalAniListEnabled(): boolean {
  if (typeof window !== "undefined") {
    const rawVite = (
      import.meta as unknown as { env?: Record<string, string | undefined> }
    ).env?.VITE_ANILIST_EXTERNAL_ENABLED;
    return String(rawVite ?? "").trim().toLowerCase() === "true";
  }

  const rawServer =
    typeof process !== "undefined" ? process.env?.ANILIST_EXTERNAL_ENABLED : undefined;
  return String(rawServer ?? "").trim().toLowerCase() === "true";
}
