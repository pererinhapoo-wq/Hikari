import type { ProfileSpace } from "@/components/profile/ProfileNavRail";

export type ProfileTabParam = "animes" | "comments" | "about" | "activity";

const VALID_PROFILE_TAB_PARAMS = new Set<ProfileTabParam>([
  "animes",
  "comments",
  "about",
  "activity",
]);

/**
 * Valida e normaliza o search param `?tab=` das rotas de perfil (`/account` e `/profile/$nick`).
 * - `"overview"` e o valor legado `"favorites"` normalizam para `undefined` (categoria padrão `Visão Geral`),
 *   evitando parâmetros redundantes na URL e mantendo compatibilidade retroativa.
 * - Valores inválidos ou não reconhecidos retornam `undefined`.
 */
export function validateProfileTabParam(
  rawTab: unknown,
): ProfileTabParam | undefined {
  if (typeof rawTab !== "string") return undefined;
  const trimmed = rawTab.trim();
  if (!trimmed || trimmed === "overview" || trimmed === "favorites") {
    return undefined;
  }
  return VALID_PROFILE_TAB_PARAMS.has(trimmed as ProfileTabParam)
    ? (trimmed as ProfileTabParam)
    : undefined;
}

/**
 * Converte um `ProfileSpace` para o search param `?tab=` correspondente.
 * `"overview"` (Visão Geral) é representado pela ausência de `tab` na URL.
 */
export function spaceToProfileTabParam(
  space: ProfileSpace,
): ProfileTabParam | undefined {
  return space === "overview" ? undefined : space;
}

/**
 * Resolve o espaço ativo da rota `/account` a partir de `?tab=`.
 */
export function resolveAccountProfileSpace(
  tab: ProfileTabParam | undefined,
): ProfileSpace {
  return tab ?? "overview";
}

export interface PublicProfileSpacePermissions {
  canViewComments: boolean;
  canViewHistory: boolean;
}

/**
 * Resolve o espaço ativo da rota `/profile/$nick` a partir de `?tab=` e das permissões de privacidade.
 * - Enquanto o perfil ainda está carregando (`permissions == null`), preserva abas públicas válidas
 *   para evitar flicker antes da resolução.
 * - Após carregar, faz fallback seguro para `"overview"` caso a aba não exista no perfil público
 *   (`"animes"`) ou esteja bloqueada por privacidade.
 */
export function resolvePublicProfileSpace(
  tab: ProfileTabParam | undefined,
  permissions?: PublicProfileSpacePermissions | null,
): ProfileSpace {
  if (!tab || tab === "animes") {
    return "overview";
  }

  if (!permissions) {
    return tab;
  }

  if (tab === "comments") {
    return permissions.canViewComments ? "comments" : "overview";
  }

  if (tab === "activity") {
    return permissions.canViewHistory ? "activity" : "overview";
  }

  return "about";
}

/**
 * Atualiza o objeto de search params com o `?tab=` correspondente à próxima categoria,
 * preservando os demais parâmetros existentes e removendo `tab` ao voltar para `"overview"`.
 */
export function buildProfileSearchWithTab<T extends object>(
  prev: T | undefined,
  nextSpace: ProfileSpace,
): Omit<T, "tab"> & { tab?: ProfileTabParam } {
  const next = { ...(prev ?? {}) } as Record<string, unknown>;
  const nextTab = spaceToProfileTabParam(nextSpace);

  if (nextTab) {
    next.tab = nextTab;
  } else {
    delete next.tab;
  }

  return next as Omit<T, "tab"> & { tab?: ProfileTabParam };
}

/**
 * Constrói os search params preservados durante o redirecionamento do próprio perfil
 * (`/profile/$nick` -> `/account`), evitando perda de `?tab=` ou outros filtros ativos.
 */
export function buildOwnerRedirectSearch(
  search: object,
  fallbackStatus?: string,
): Record<string, string> {
  const record = search as Record<string, unknown>;
  const next: Record<string, string> = {};
  const keys = [
    "tab",
    "status",
    "studio",
    "studioId",
    "dublador",
    "dubladorId",
    "staff",
    "staffId",
    "person",
    "personId",
  ] as const;

  for (const key of keys) {
    const val = record[key];
    if (typeof val === "string" && val.length > 0) {
      next[key] = val;
    }
  }

  if (!next.status && fallbackStatus) {
    next.status = fallbackStatus;
  }

  return next;
}
