import type { AnimeRecentBadges } from "@/lib/types";

/**
 * Janela exata de expiração automática para selos temporários: 24 horas (86.400.000 ms).
 * Ao completar exatamente 24 horas (>= 24h) ou em caso de data ausente/inválida,
 * o selo é ocultado visualmente sem alterar dados salvos no banco.
 */
export const BADGE_EXPIRATION_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface BadgeLancamentoCheckParams {
  badgeLancamentoActive: boolean;
  publishedAtMs: number | null | undefined;
  nowMs?: number;
}

/**
 * Determina se o selo LANÇAMENTO deve ser exibido visualmente:
 * - A flag administrativa "badge_lancamento" deve estar ativa.
 * - Utiliza a data real de publicação original ("publishedAt") do episódio.
 * - Exibe somente durante as primeiras 24 horas (< 24h).
 * - Ao completar exatamente 24 horas (>= 24h), oculta visualmente.
 * - Se a data for ausente, inválida ou futura, não exibe.
 */
export function shouldDisplayBadgeLancamento({
  badgeLancamentoActive,
  publishedAtMs,
  nowMs,
}: BadgeLancamentoCheckParams): boolean {
  if (!badgeLancamentoActive) return false;
  if (
    publishedAtMs === null ||
    publishedAtMs === undefined ||
    !Number.isFinite(publishedAtMs) ||
    publishedAtMs <= 0
  ) {
    return false;
  }

  const currentMs = typeof nowMs === "number" && Number.isFinite(nowMs) ? nowMs : Date.now();
  const elapsedMs = currentMs - publishedAtMs;

  return elapsedMs >= 0 && elapsedMs < BADGE_EXPIRATION_WINDOW_MS;
}

export interface BadgeNovoCheckParams {
  badgeNovoActive: boolean;
  animeCreatedAtMs: number | null | undefined;
  nowMs?: number;
}

/**
 * Determina se o selo NOVO deve ser exibido visualmente:
 * - A flag administrativa "badge_novo" deve estar ativa.
 * - Utiliza a data original de criação/cadastro do anime ("createdAt").
 * - Exibe somente durante as primeiras 24 horas (< 24h).
 * - Ao completar exatamente 24 horas (>= 24h), oculta visualmente.
 * - Atualizações posteriores do anime, edições ou novos episódios não reiniciam o prazo.
 * - Se a data original do anime for ausente, inválida ou futura, não exibe.
 */
export function shouldDisplayBadgeNovo({
  badgeNovoActive,
  animeCreatedAtMs,
  nowMs,
}: BadgeNovoCheckParams): boolean {
  if (!badgeNovoActive) return false;
  if (
    animeCreatedAtMs === null ||
    animeCreatedAtMs === undefined ||
    !Number.isFinite(animeCreatedAtMs) ||
    animeCreatedAtMs <= 0
  ) {
    return false;
  }

  const currentMs = typeof nowMs === "number" && Number.isFinite(nowMs) ? nowMs : Date.now();
  const elapsedMs = currentMs - animeCreatedAtMs;

  return elapsedMs >= 0 && elapsedMs < BADGE_EXPIRATION_WINDOW_MS;
}

export interface BadgeFinalCheckParams {
  badgeFinalActive: boolean;
  animeStatus?: string | null;
}

/**
 * Determina se o selo FINAL deve ser exibido visualmente:
 * - Permanente enquanto a marcação administrativa de anime finalizado estiver ativa.
 * - Não possui prazo de expiração de 24 horas.
 */
export function shouldDisplayBadgeFinal({
  badgeFinalActive,
}: BadgeFinalCheckParams): boolean {
  return Boolean(badgeFinalActive);
}

export interface EffectiveEpisodeBadges {
  showLancamento: boolean;
  showNovo: boolean;
  showFinal: boolean;
}

export interface ResolveEffectiveEpisodeBadgesInput {
  episode: {
    badge?: "LANÇAMENTO" | "NOVO" | "FINAL" | null;
    recentBadges?: AnimeRecentBadges | null;
    publishedTimestamp?: number | null;
    episodePublishedAtTimestamp?: number | null;
    animeCreatedAtTimestamp?: number | null;
  };
  nowMs?: number;
  showRecentBadges?: boolean;
}

/**
 * Resolve os selos visuais efetivos para um episódio, combinando as flags
 * administrativas com o tempo decorrido para expiração automática.
 */
export function resolveEffectiveEpisodeBadges({
  episode,
  nowMs,
  showRecentBadges = true,
}: ResolveEffectiveEpisodeBadgesInput): EffectiveEpisodeBadges {
  if (!showRecentBadges) {
    return {
      showLancamento: false,
      showNovo: false,
      showFinal: false,
    };
  }

  const rawLancamento = Boolean(
    episode.recentBadges?.lancamento ||
      (!episode.recentBadges && episode.badge === "LANÇAMENTO"),
  );

  const rawNovo = Boolean(
    episode.recentBadges?.novo ||
      (!episode.recentBadges && episode.badge === "NOVO"),
  );

  const rawFinal = Boolean(
    episode.recentBadges?.final ||
      (!episode.recentBadges && episode.badge === "FINAL"),
  );

  const publishedAtMs =
    episode.episodePublishedAtTimestamp ?? episode.publishedTimestamp ?? null;

  const animeCreatedAtMs = episode.animeCreatedAtTimestamp ?? null;

  const showLancamento = shouldDisplayBadgeLancamento({
    badgeLancamentoActive: rawLancamento,
    publishedAtMs,
    nowMs,
  });

  const showNovo = shouldDisplayBadgeNovo({
    badgeNovoActive: rawNovo,
    animeCreatedAtMs,
    nowMs,
  });

  const showFinal = shouldDisplayBadgeFinal({
    badgeFinalActive: rawFinal,
  });

  return {
    showLancamento,
    showNovo,
    showFinal,
  };
}
