import { create } from "zustand";
import { createJSONStorage, persist, type StateStorage } from "zustand/middleware";
import {
  hasLocalPublishedEpisodes,
  type LocalAnime,
  type SlimAnime,
} from "@/lib/types";
import { flushAnimes, loadAnimes, markCatalogPersistedRef, scheduleSave } from "@/lib/catalog-storage";
import { pruneProgressKeys, withQuotaRetry } from "@/lib/storage-prune";
import { setAnimeUserClientCacheOwner } from "@/lib/anime-user-client-cache";
import { setActiveTrackingCacheUser } from "@/lib/tracking-client-cache";

export type ContinueWatch = {
  animeId: string;
  episodeId: string;
  episodeNumber: number;
  episodeTitle: string;
  cover: string;
  title: string;
  updatedAt: number;
};

const LEGACY_CATALOG_STORAGE_KEY = "hikari-catalog-v1";
const USER_STATE_STORAGE_KEY = "hikari-user-state-v1";
const MAX_WATCHED_PER_ANIME = 250;
const MAX_WATCHED_ANIMES = 100;
const MAX_SNAPSHOTS = 100;
const MAX_PERSISTED_USERS = 3;

export function slimSnapshot(anime: SlimAnime): SlimAnime {
  return {
    id: anime.id,
    anilistId: anime.anilistId,
    malId: anime.malId,
    kitsuId: anime.kitsuId,
    titles: anime.titles ?? { romaji: "", english: "", native: "" },
    cover: anime.cover ?? "",
    banner: "",
    synopsis: "", // sem sinopse completa para otimizar espaço no localStorage
    score: anime.score ?? null,
    genres: (anime.genres ?? []).slice(0, 3),
    format: anime.format ?? "TV",
    status: anime.status ?? "",
    episodesCount: anime.episodesCount ?? null,
    season: anime.season ?? null,
    year: anime.year ?? null,
    trailerId: null,
    color: anime.color,
    source: "cache",
    ...(typeof anime.hasEpisode === "boolean" ? { hasEpisode: anime.hasEpisode } : {}),
    ...(typeof anime.isDubbed === "boolean" ? { isDubbed: anime.isDubbed } : {}),
    ...(typeof anime.showInRecent === "boolean"
      ? { showInRecent: anime.showInRecent }
      : {}),
    ...(anime.countryOfOrigin ? { countryOfOrigin: anime.countryOfOrigin } : {}),
    ...(anime.duplicateOfId ? { duplicateOfId: anime.duplicateOfId } : {}),
  };
}

export function measureLocalStorageSizes(): Record<string, number> {
  if (typeof window === "undefined" || !window.localStorage) return {};
  const result: Record<string, number> = {};
  try {
    for (let i = 0; i < window.localStorage.length; i++) {
      const key = window.localStorage.key(i);
      if (key) {
        const val = window.localStorage.getItem(key);
        result[key] = val ? new Blob([val]).size : 0;
      }
    }
  } catch {
    // ignore
  }
  return result;
}

function slimSnapshotsRecord(
  record: Record<string, SlimAnime> | undefined,
  allowedIds?: Iterable<string>,
): Record<string, SlimAnime> {
  if (!record) return {};
  const allowedSet = allowedIds ? new Set(allowedIds) : null;
  const out: Record<string, SlimAnime> = {};
  let count = 0;

  // Prioriza IDs ainda presentes na lista ou no Continuar Assistindo
  if (allowedSet) {
    for (const id of allowedSet) {
      if (count >= MAX_SNAPSHOTS) break;
      const anime = record[id];
      if (anime) {
        out[id] = slimSnapshot(anime);
        count++;
      }
    }
    return out;
  }

  for (const [id, anime] of Object.entries(record)) {
    if (count >= MAX_SNAPSHOTS) break;
    if (anime) {
      out[id] = slimSnapshot(anime);
      count++;
    }
  }
  return out;
}

function limitWatchedRecord(
  record: Record<string, string[]> | undefined,
  priorityIds?: Iterable<string>,
): Record<string, string[]> {
  if (!record) return {};
  const out: Record<string, string[]> = {};
  const prioritySet = new Set(priorityIds ?? []);
  const entries = Object.entries(record).filter(
    ([, eps]) => Array.isArray(eps) && eps.length > 0,
  );

  // Coloca animes prioritários primeiro (ex: Continuar Assistindo e Minha Lista)
  entries.sort(([idA], [idB]) => {
    const aPri = prioritySet.has(idA) ? 1 : 0;
    const bPri = prioritySet.has(idB) ? 1 : 0;
    return bPri - aPri;
  });

  const limited = entries.slice(0, MAX_WATCHED_ANIMES);
  for (const [animeId, eps] of limited) {
    out[animeId] =
      eps.length > MAX_WATCHED_PER_ANIME
        ? eps.slice(eps.length - MAX_WATCHED_PER_ANIME)
        : eps;
  }
  return out;
}

function pickUserKeys(
  record: Record<string, unknown> | undefined,
  currentUserId: string | null,
): string[] {
  const keys = Object.keys(record ?? {});
  if (!currentUserId || !keys.includes(currentUserId)) {
    return keys.slice(-MAX_PERSISTED_USERS);
  }
  const others = keys.filter((k) => k !== currentUserId);
  return [...others.slice(-(MAX_PERSISTED_USERS - 1)), currentUserId];
}

function slimUserListsRecord(
  record: Record<string, string[]> | undefined,
  currentUserId: string | null,
): Record<string, string[]> {
  if (!record) return {};
  const out: Record<string, string[]> = {};
  for (const userId of pickUserKeys(record, currentUserId)) {
    const list = record[userId];
    if (Array.isArray(list)) {
      out[userId] = list.slice(0, MAX_SNAPSHOTS);
    }
  }
  return out;
}

function slimUserSnapshotsRecord(
  record: Record<string, Record<string, SlimAnime>> | undefined,
  userLists: Record<string, string[]> | undefined,
  currentUserId: string | null,
): Record<string, Record<string, SlimAnime>> {
  if (!record) return {};
  const out: Record<string, Record<string, SlimAnime>> = {};
  for (const userId of pickUserKeys(record, currentUserId)) {
    const userSnaps = record[userId];
    if (userSnaps) {
      out[userId] = slimSnapshotsRecord(userSnaps, userLists?.[userId]);
    }
  }
  return out;
}

function slimUserContinueRecord(
  record: Record<string, ContinueWatch[]> | undefined,
  currentUserId: string | null,
): Record<string, ContinueWatch[]> {
  if (!record) return {};
  const out: Record<string, ContinueWatch[]> = {};
  for (const userId of pickUserKeys(record, currentUserId)) {
    const list = record[userId];
    if (Array.isArray(list)) {
      out[userId] = list.slice(0, 12);
    }
  }
  return out;
}

function limitUserWatchedRecord(
  record: Record<string, Record<string, string[]>> | undefined,
  userLists: Record<string, string[]> | undefined,
  currentUserId: string | null,
): Record<string, Record<string, string[]>> {
  if (!record) return {};
  const out: Record<string, Record<string, string[]>> = {};
  for (const userId of pickUserKeys(record, currentUserId)) {
    const userWatched = record[userId];
    if (userWatched) {
      out[userId] = limitWatchedRecord(userWatched, userLists?.[userId]);
    }
  }
  return out;
}

const quotaSafeStorage: StateStorage = {
  getItem: (name) => {
    if (typeof window === "undefined") return null;
    try {
      return window.localStorage.getItem(name);
    } catch {
      return null;
    }
  },
  setItem: (name, value) => {
    if (typeof window === "undefined") return;
    withQuotaRetry(() => {
      window.localStorage.setItem(name, value);
    });
  },
  removeItem: (name) => {
    if (typeof window === "undefined") return;
    try {
      window.localStorage.removeItem(name);
    } catch {
      // ignore
    }
  },
};

/**
 * Captura dados existentes de "hikari-catalog-v1" no localStorage, migra estado
 * de usuário para "hikari-user-state-v1" e retorna eventual catálogo legado
 * para gravação no IndexedDB antes de remover a chave antiga.
 */
function captureLegacyCatalogFromLocalStorage(): LocalAnime[] | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(LEGACY_CATALOG_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    const legacyState = parsed?.state ?? parsed;
    const candidate = legacyState?.animes;

    if (
      legacyState &&
      typeof legacyState === "object" &&
      !window.localStorage.getItem(USER_STATE_STORAGE_KEY)
    ) {
      const migratedContinue = Array.isArray(legacyState.continueWatching)
        ? legacyState.continueWatching.slice(0, 12)
        : [];
      const migratedMyList = Array.isArray(legacyState.myList)
        ? legacyState.myList.slice(0, MAX_SNAPSHOTS)
        : [];
      const migratedUserId =
        typeof legacyState.currentUserId === "string"
          ? legacyState.currentUserId
          : null;
      const migratedUserLists = slimUserListsRecord(
        legacyState.userLists,
        migratedUserId,
      );
      const priorityIds = [
        ...migratedMyList,
        ...migratedContinue.map((c: ContinueWatch) => c?.animeId).filter(Boolean),
      ];

      const migratedPayload = {
        state: {
          myList: migratedMyList,
          snapshots: slimSnapshotsRecord(legacyState.snapshots, priorityIds),
          userLists: migratedUserLists,
          userSnapshots: slimUserSnapshotsRecord(
            legacyState.userSnapshots,
            migratedUserLists,
            migratedUserId,
          ),
          currentUserId: migratedUserId,
          continueWatching: migratedContinue,
          watchedEpisodes: limitWatchedRecord(
            legacyState.watchedEpisodes,
            priorityIds,
          ),
          anonymousWatchedEpisodes: limitWatchedRecord(
            legacyState.anonymousWatchedEpisodes,
            priorityIds,
          ),
          userWatchedEpisodes: limitUserWatchedRecord(
            legacyState.userWatchedEpisodes,
            migratedUserLists,
            migratedUserId,
          ),
        },
        version: 2,
      };
      withQuotaRetry(() => {
        window.localStorage.setItem(
          USER_STATE_STORAGE_KEY,
          JSON.stringify(migratedPayload),
        );
      });
    }

    if (Array.isArray(candidate) && candidate.length > 0) {
      return candidate as LocalAnime[];
    }

    // Sem catálogo legado pendente -> remove a chave antiga imediatamente
    window.localStorage.removeItem(LEGACY_CATALOG_STORAGE_KEY);
  } catch (err) {
    console.warn("[Hikari] Erro ao capturar catálogo legado do localStorage:", err);
  }
  return null;
}

// Capturado imediatamente na avaliação do módulo antes de qualquer gravação do persist
const initialLegacyCatalog: LocalAnime[] | null = captureLegacyCatalogFromLocalStorage();

type HikariState = {
  animes: LocalAnime[];
  myList: string[];
  snapshots: Record<string, SlimAnime>;
  userLists: Record<string, string[]>;
  userSnapshots: Record<string, Record<string, SlimAnime>>;
  currentUserId: string | null;
  continueWatching: ContinueWatch[];
  anonymousContinueWatching: ContinueWatch[];
  userContinueWatching: Record<string, ContinueWatch[]>;

  /**
   * Episódios que o usuário já abriu/assistiu (visão ativa da sessão atual).
   * Chave: animeId
   * Valor: lista de episodeId
   */
  watchedEpisodes: Record<string, string[]>;

  /**
   * Progresso local isolado de usuários anônimos.
   */
  anonymousWatchedEpisodes: Record<string, string[]>;

  /**
   * Progresso de reprodução particionado por usuário autenticado.
   */
  userWatchedEpisodes: Record<string, Record<string, string[]>>;

  hydrated: boolean;

  setHydrated: (v: boolean) => void;
  setCurrentUserId: (userId: string | null) => void;
  upsertAnime: (anime: LocalAnime) => void;
  upsertAnimesBatch: (animes: LocalAnime[]) => void;
  removeAnime: (id: string) => void;
  toggleHidden: (id: string) => void;
  importAll: (animes: LocalAnime[]) => void;
  isInList: (id: string, userId?: string | null) => boolean;
  toggleList: (anime: SlimAnime, userId?: string | null) => void;

  markContinue: (entry: ContinueWatch) => void;
  clearContinue: (animeId: string) => void;

  /**
   * Marca um episódio como assistido.
   */
  markEpisodeWatched: (animeId: string, episodeId: string) => void;

  /**
   * Verifica se um episódio foi assistido.
   */
  isEpisodeWatched: (animeId: string, episodeId: string) => boolean;
};

export const useHikariStore = create<HikariState>()(
  persist(
    (set, get) => ({
      animes: [],
      myList: [],
      snapshots: {},
      userLists: {},
      userSnapshots: {},
      currentUserId: null,
      continueWatching: [],
      anonymousContinueWatching: [],
      userContinueWatching: {},
      watchedEpisodes: {},
      anonymousWatchedEpisodes: {},
      userWatchedEpisodes: {},
      hydrated: false,

      setHydrated: (v) => set({ hydrated: v }),

      setCurrentUserId: (userId) => {
        const normalizedUserId = userId && userId.trim() ? userId.trim() : null;
        const prevUserId = get().currentUserId;

        if (typeof window !== "undefined") {
          setAnimeUserClientCacheOwner(normalizedUserId);
          setActiveTrackingCacheUser(normalizedUserId);
          if (prevUserId !== normalizedUserId) {
            setActiveWatchedSyncUser(normalizedUserId);
          }
        }

        if (prevUserId === normalizedUserId) {
          return;
        }

        set((s) => {
          // Se estava logado antes, guarda o progresso do usuário anterior
          const prevUserWatched = s.currentUserId
            ? {
                ...(s.userWatchedEpisodes ?? {}),
                [s.currentUserId]: s.watchedEpisodes ?? {},
              }
            : s.userWatchedEpisodes ?? {};
          const prevUserContinue = s.currentUserId
            ? {
                ...(s.userContinueWatching ?? {}),
                [s.currentUserId]: s.continueWatching ?? [],
              }
            : s.userContinueWatching ?? {};
          const nextAnonymousContinue =
            s.currentUserId === null
              ? (s.continueWatching ?? [])
              : (s.anonymousContinueWatching ?? []);
          const nextAnonymousWatched =
            s.currentUserId === null
              ? (s.watchedEpisodes ?? {})
              : (s.anonymousWatchedEpisodes ?? {});

          if (!normalizedUserId) {
            // Logout: limpa sessão autenticada e restaura progresso anônimo local
            return {
              currentUserId: null,
              myList: [],
              snapshots: {},
              userWatchedEpisodes: prevUserWatched,
              userContinueWatching: prevUserContinue,
              anonymousWatchedEpisodes: nextAnonymousWatched,
              anonymousContinueWatching: nextAnonymousContinue,
              watchedEpisodes: nextAnonymousWatched,
              continueWatching: nextAnonymousContinue,
            };
          }

          // Login ou troca de conta: estrito isolamento por userId (nunca herda myList/snapshots/continueWatching de outro usuário)
          const existingUserList = s.userLists?.[normalizedUserId] ?? [];
          const existingUserSnapshots = s.userSnapshots?.[normalizedUserId] ?? {};
          const existingUserWatched = prevUserWatched[normalizedUserId] ?? {};
          const existingUserContinue = prevUserContinue[normalizedUserId] ?? [];

          return {
            currentUserId: normalizedUserId,
            myList: existingUserList,
            snapshots: existingUserSnapshots,
            userLists: {
              ...(s.userLists ?? {}),
              [normalizedUserId]: existingUserList,
            },
            userSnapshots: {
              ...(s.userSnapshots ?? {}),
              [normalizedUserId]: existingUserSnapshots,
            },
            userWatchedEpisodes: prevUserWatched,
            userContinueWatching: prevUserContinue,
            anonymousWatchedEpisodes: nextAnonymousWatched,
            anonymousContinueWatching: nextAnonymousContinue,
            watchedEpisodes: existingUserWatched,
            continueWatching: existingUserContinue,
          };
        });
      },

      upsertAnime: (anime) =>
        set((s) => {
          const idx = s.animes.findIndex((a) => a.id === anime.id);

          if (idx === -1) {
            return {
              animes: [anime, ...s.animes],
            };
          }

          const next = s.animes.slice();
          next[idx] = mergeLocalAnimePreservingMediaFlags(next[idx], anime);

          return {
            animes: next,
          };
        }),

      upsertAnimesBatch: (items) => {
        if (!Array.isArray(items) || items.length === 0) return;

        set((s) => {
          const indexById = new Map<string, number>();
          for (let i = 0; i < s.animes.length; i++) {
            indexById.set(s.animes[i].id, i);
          }

          let next: LocalAnime[] | null = null;
          const prepended: LocalAnime[] = [];
          const prependedIndexById = new Map<string, number>();

          for (const anime of items) {
            const existingIdx = indexById.get(anime.id);
            if (existingIdx !== undefined) {
              const base = next ?? (next = s.animes.slice());
              const prev = base[existingIdx];
              base[existingIdx] = mergeLocalAnimePreservingMediaFlags(prev, anime);
            } else {
              const pIdx = prependedIndexById.get(anime.id);
              if (pIdx !== undefined) {
                prepended[pIdx] = mergeLocalAnimePreservingMediaFlags(
                  prepended[pIdx],
                  anime,
                );
              } else {
                prependedIndexById.set(anime.id, prepended.length);
                prepended.push(anime);
              }
            }
          }

          if (!next && prepended.length === 0) {
            return s;
          }

          const baseList = next ?? s.animes;
          return {
            animes:
              prepended.length > 0
                ? [...prepended.reverse(), ...baseList]
                : baseList,
          };
        });
      },

      removeAnime: (id) =>
        set((s) => {
          const watchedEpisodes = {
            ...s.watchedEpisodes,
          };

          delete watchedEpisodes[id];

          return {
            animes: s.animes.filter((a) => a.id !== id),
            myList: s.myList.filter((x) => x !== id),
            continueWatching: s.continueWatching.filter((c) => c.animeId !== id),
            watchedEpisodes,
          };
        }),

      toggleHidden: (id) =>
        set((s) => ({
          animes: s.animes.map((a) =>
            a.id === id
              ? {
                  ...a,
                  hidden: !a.hidden,
                }
              : a,
          ),
        })),

      importAll: (animes) =>
        set({
          animes,
        }),

      isInList: (id, userId) => {
        const activeUserId = userId ?? get().currentUserId;
        if (!activeUserId) return false;
        const list = get().userLists?.[activeUserId] ?? get().myList;
        return list.includes(id);
      },

      toggleList: (anime, userId) => {
        const activeUserId = userId ?? get().currentUserId;
        if (!activeUserId) {
          console.warn(
            "[Hikari] Operação de gravação bloqueada: Minha Lista é exclusiva para usuários autenticados.",
          );
          return;
        }

        set((s) => {
          const currentList =
            s.userLists?.[activeUserId] ?? (s.myList.length > 0 ? [...s.myList] : []);
          const currentSnapshots =
            s.userSnapshots?.[activeUserId] ??
            (Object.keys(s.snapshots).length > 0 ? { ...s.snapshots } : {});

          const on = currentList.includes(anime.id);
          const nextList = (on
            ? currentList.filter((x) => x !== anime.id)
            : [anime.id, ...currentList]
          ).slice(0, MAX_SNAPSHOTS);

          const nextSnapshots = {
            ...currentSnapshots,
          };

          if (on) {
            delete nextSnapshots[anime.id];
          } else {
            nextSnapshots[anime.id] = slimSnapshot(anime);
          }

          const boundedSnapshots = slimSnapshotsRecord(nextSnapshots, nextList);

          return {
            userLists: slimUserListsRecord(
              {
                ...(s.userLists ?? {}),
                [activeUserId]: nextList,
              },
              activeUserId,
            ),
            userSnapshots: slimUserSnapshotsRecord(
              {
                ...(s.userSnapshots ?? {}),
                [activeUserId]: boundedSnapshots,
              },
              {
                ...(s.userLists ?? {}),
                [activeUserId]: nextList,
              },
              activeUserId,
            ),
            myList: nextList,
            snapshots: boundedSnapshots,
          };
        });
      },

      markContinue: (entry) =>
        set((s) => {
          const currentWatched = s.watchedEpisodes[entry.animeId] ?? [];
          const alreadyWatched = currentWatched.includes(entry.episodeId);

          let nextWatched = currentWatched;
          if (!alreadyWatched) {
            const updated = [...currentWatched, entry.episodeId];
            nextWatched =
              updated.length > MAX_WATCHED_PER_ANIME
                ? updated.slice(updated.length - MAX_WATCHED_PER_ANIME)
                : updated;
          }

          const continueWatching = [
            entry,
            ...s.continueWatching.filter((c) => c.animeId !== entry.animeId),
          ].slice(0, 12);

          const priorityIds = [
            entry.animeId,
            ...s.myList,
            ...continueWatching.map((c) => c.animeId),
          ];

          const watchedEpisodes = alreadyWatched
            ? s.watchedEpisodes
            : limitWatchedRecord(
                {
                  ...s.watchedEpisodes,
                  [entry.animeId]: nextWatched,
                },
                priorityIds,
              );

          if (s.currentUserId) {
            return {
              continueWatching,
              userContinueWatching: slimUserContinueRecord(
                {
                  ...(s.userContinueWatching ?? {}),
                  [s.currentUserId]: continueWatching,
                },
                s.currentUserId,
              ),
              watchedEpisodes,
              userWatchedEpisodes: limitUserWatchedRecord(
                {
                  ...(s.userWatchedEpisodes ?? {}),
                  [s.currentUserId]: watchedEpisodes,
                },
                s.userLists,
                s.currentUserId,
              ),
            };
          } else {
            return {
              continueWatching,
              anonymousContinueWatching: continueWatching,
              watchedEpisodes,
              anonymousWatchedEpisodes: watchedEpisodes,
            };
          }
        }),

      clearContinue: (animeId) =>
        set((s) => {
          const continueWatching = s.continueWatching.filter(
            (c) => c.animeId !== animeId,
          );
          if (s.currentUserId) {
            return {
              continueWatching,
              userContinueWatching: slimUserContinueRecord(
                {
                  ...(s.userContinueWatching ?? {}),
                  [s.currentUserId]: continueWatching,
                },
                s.currentUserId,
              ),
            };
          }
          return {
            continueWatching,
            anonymousContinueWatching: continueWatching,
          };
        }),

      markEpisodeWatched: (animeId, episodeId) =>
        set((s) => {
          const current = s.watchedEpisodes[animeId] ?? [];

          // Evita recriar watchedEpisodes se o episódio já estiver registrado
          if (current.includes(episodeId)) {
            return s;
          }

          const updated = [...current, episodeId];
          const clamped =
            updated.length > MAX_WATCHED_PER_ANIME
              ? updated.slice(updated.length - MAX_WATCHED_PER_ANIME)
              : updated;

          const priorityIds = [
            animeId,
            ...s.myList,
            ...s.continueWatching.map((c) => c.animeId),
          ];
          const nextWatched = limitWatchedRecord(
            {
              ...s.watchedEpisodes,
              [animeId]: clamped,
            },
            priorityIds,
          );

          if (s.currentUserId) {
            return {
              watchedEpisodes: nextWatched,
              userWatchedEpisodes: limitUserWatchedRecord(
                {
                  ...(s.userWatchedEpisodes ?? {}),
                  [s.currentUserId]: nextWatched,
                },
                s.userLists,
                s.currentUserId,
              ),
            };
          } else {
            return {
              watchedEpisodes: nextWatched,
              anonymousWatchedEpisodes: nextWatched,
            };
          }
        }),

      isEpisodeWatched: (animeId, episodeId) => {
        const s = get();
        if (s.currentUserId) {
          // Usuário autenticado: o servidor é a fonte da verdade (cache de sessão particionado por usuário)
          const userEpisodes = s.userWatchedEpisodes?.[s.currentUserId]?.[animeId];
          if (userEpisodes) {
            return userEpisodes.includes(episodeId);
          }
          return s.watchedEpisodes[animeId]?.includes(episodeId) ?? false;
        }
        // Usuário anônimo: isolamento exclusivo no progresso local anônimo
        return (
          s.anonymousWatchedEpisodes?.[animeId]?.includes(episodeId) ??
          s.watchedEpisodes[animeId]?.includes(episodeId) ??
          false
        );
      },
    }),
    {
      name: USER_STATE_STORAGE_KEY,
      version: 2,
      storage: createJSONStorage(() => quotaSafeStorage),

      migrate: (persistedState: unknown, version: number) => {
        if (version < 2 && persistedState && typeof persistedState === "object") {
          const stateObj = persistedState as {
            animes?: LocalAnime[];
            state?: { animes?: LocalAnime[] };
          };
          const legacy = stateObj.state?.animes ?? stateObj.animes;
          if (Array.isArray(legacy) && legacy.length > 0) {
            scheduleSave(legacy);
          }
        }
        return persistedState as HikariState;
      },

      onRehydrateStorage: () => (state) => {
        // A hidratação só é concluída após carregar o catálogo do IndexedDB ou fallback
        if (typeof window !== "undefined") {
          try {
            if (window.sessionStorage.getItem("hikari_signed_out") === "true") {
              state?.setCurrentUserId(null);
            }
          } catch {
            // ignore
          }
        }
      },

      partialize: (s) => {
        const myList = (s.myList ?? []).slice(0, MAX_SNAPSHOTS);
        const continueWatching = (s.continueWatching ?? []).slice(0, 12);
        const priorityIds = [
          ...myList,
          ...continueWatching.map((c) => c.animeId),
        ];
        const userLists = slimUserListsRecord(s.userLists, s.currentUserId);
        return {
          myList,
          snapshots: slimSnapshotsRecord(s.snapshots, priorityIds),
          userLists,
          userSnapshots: slimUserSnapshotsRecord(
            s.userSnapshots,
            userLists,
            s.currentUserId,
          ),
          currentUserId: s.currentUserId,
          continueWatching,
          anonymousContinueWatching: (s.anonymousContinueWatching ?? []).slice(0, 12),
          userContinueWatching: slimUserContinueRecord(
            s.userContinueWatching,
            s.currentUserId,
          ),
          watchedEpisodes: limitWatchedRecord(s.watchedEpisodes, priorityIds),
          anonymousWatchedEpisodes: limitWatchedRecord(
            s.anonymousWatchedEpisodes,
            priorityIds,
          ),
          userWatchedEpisodes: limitUserWatchedRecord(
            s.userWatchedEpisodes,
            userLists,
            s.currentUserId,
          ),
        };
      },
    },
  ),
);

let activeWatchedSyncUserId: string | null = null;
let watchedSyncEpoch = 0;
const syncedCatalogUsers = new Set<string>();
const syncedAnimeWatchedKeys = new Set<string>();
const inFlightCatalogWatchedSync = new Map<string, Promise<void>>();
const inFlightAnimeWatchedSync = new Map<string, Promise<void>>();

function setActiveWatchedSyncUser(userId: string | null): void {
  activeWatchedSyncUserId = userId;
  watchedSyncEpoch += 1;
  syncedCatalogUsers.clear();
  syncedAnimeWatchedKeys.clear();
  inFlightCatalogWatchedSync.clear();
  inFlightAnimeWatchedSync.clear();
}

/**
 * Hidrata os episódios assistidos de um anime específico no store a partir de um payload
 * autoritativo já obtido (ex.: fetchAnimeUserInitialState no loader), evitando consulta extra.
 */
export function hydrateAnimeWatchedEpisodes(
  userId: string,
  animeIds: string[],
  episodeIds: string[],
): boolean {
  if (typeof window === "undefined" || !userId) return false;
  const cleanIds = Array.from(
    new Set(animeIds.map((id) => id.trim()).filter(Boolean)),
  );
  if (cleanIds.length === 0) return false;

  if (useHikariStore.getState().currentUserId !== userId) {
    return false;
  }

  activeWatchedSyncUserId = userId;
  const uniqueEpIds = Array.from(new Set(episodeIds));

  useHikariStore.setState((s) => {
    const prevUserMap = s.userWatchedEpisodes?.[userId] ?? {};
    const nextUserMap = { ...prevUserMap };
    const nextActiveWatched = { ...s.watchedEpisodes };

    for (const cid of cleanIds) {
      nextUserMap[cid] = uniqueEpIds;
      nextActiveWatched[cid] = uniqueEpIds;
    }

    return {
      watchedEpisodes: nextActiveWatched,
      userWatchedEpisodes: {
        ...(s.userWatchedEpisodes ?? {}),
        [userId]: nextUserMap,
      },
    };
  });

  for (const cid of cleanIds) {
    syncedAnimeWatchedKeys.add(`${userId}::${cid}`);
  }
  return true;
}

/**
 * Invalida o cache de sincronização de episódios assistidos após mutações
 * (ex.: conclusão de episódio no player, marcação manual ou edição na coleção).
 */
export function invalidateWatchedEpisodesCache(
  userId: string | null | undefined,
  animeIds?: string[],
): void {
  if (typeof window === "undefined" || !userId) return;
  watchedSyncEpoch += 1;
  syncedCatalogUsers.delete(userId);
  inFlightCatalogWatchedSync.delete(userId);

  if (!animeIds || animeIds.length === 0) {
    const prefix = `${userId}::`;
    for (const key of Array.from(syncedAnimeWatchedKeys)) {
      if (key.startsWith(prefix)) syncedAnimeWatchedKeys.delete(key);
    }
    for (const key of Array.from(inFlightAnimeWatchedSync.keys())) {
      if (key.startsWith(prefix)) inFlightAnimeWatchedSync.delete(key);
    }
    return;
  }

  for (const rawId of animeIds) {
    const clean = rawId.trim();
    if (!clean) continue;
    const key = `${userId}::${clean}`;
    syncedAnimeWatchedKeys.delete(key);
    inFlightAnimeWatchedSync.delete(key);
  }
}

/**
 * Sincroniza o progresso assistido do usuário autenticado a partir do PostgreSQL (user_watched_episode).
 * Usa singleflight por usuário/anime e cache em sessão invalidado por mutações e troca de conta.
 */
export async function syncAuthenticatedWatchedEpisodes(
  userId: string,
  animeId?: string,
  options?: { force?: boolean; candidateIds?: string[] },
): Promise<void> {
  if (typeof window === "undefined" || !userId) return;
  if (useHikariStore.getState().currentUserId !== userId) return;

  activeWatchedSyncUserId = userId;
  const force = Boolean(options?.force);

  if (animeId) {
    const cleanAnimeId = animeId.trim();
    if (!cleanAnimeId) return;
    const animeKey = `${userId}::${cleanAnimeId}`;
    const candidateIds = Array.from(
      new Set(
        [cleanAnimeId, ...(options?.candidateIds ?? [])]
          .map((id) => id.trim())
          .filter(Boolean),
      ),
    );

    if (!force && (syncedCatalogUsers.has(userId) || syncedAnimeWatchedKeys.has(animeKey))) {
      return;
    }

    const existingFlight = inFlightAnimeWatchedSync.get(animeKey);
    if (existingFlight) {
      return existingFlight;
    }

    const existingCatalogFlight = inFlightCatalogWatchedSync.get(userId);
    if (existingCatalogFlight && !force) {
      return existingCatalogFlight;
    }

    const requestEpoch = watchedSyncEpoch;
    let flightRef: Promise<void> | null = null;

    const promise = (async () => {
      try {
        const { getAnimeWatchedEpisodes } = await import(
          "@/lib/profile-playback.functions"
        );
        const epIds = await getAnimeWatchedEpisodes({
          data: { animeId: cleanAnimeId, candidateIds },
        });
        if (
          requestEpoch === watchedSyncEpoch &&
          activeWatchedSyncUserId === userId &&
          useHikariStore.getState().currentUserId === userId
        ) {
          useHikariStore.setState((s) => {
            const prevUserMap = s.userWatchedEpisodes?.[userId] ?? {};
            const nextUserMap = { ...prevUserMap };
            const nextWatched = { ...s.watchedEpisodes };
            for (const cid of candidateIds) {
              nextUserMap[cid] = epIds;
              nextWatched[cid] = epIds;
            }
            return {
              watchedEpisodes: nextWatched,
              userWatchedEpisodes: {
                ...(s.userWatchedEpisodes ?? {}),
                [userId]: nextUserMap,
              },
            };
          });
          for (const cid of candidateIds) {
            syncedAnimeWatchedKeys.add(`${userId}::${cid}`);
          }
        }
      } catch (err) {
        console.warn(
          "[Hikari] Falha não impeditiva ao sincronizar progresso com o servidor:",
          err,
        );
      } finally {
        if (inFlightAnimeWatchedSync.get(animeKey) === flightRef) {
          inFlightAnimeWatchedSync.delete(animeKey);
        }
      }
    })();

    flightRef = promise;
    inFlightAnimeWatchedSync.set(animeKey, promise);
    return promise;
  }

  if (!force && syncedCatalogUsers.has(userId)) {
    return;
  }

  const existingCatalogFlight = inFlightCatalogWatchedSync.get(userId);
  if (existingCatalogFlight) {
    return existingCatalogFlight;
  }

  const requestEpoch = watchedSyncEpoch;
  let flightRef: Promise<void> | null = null;

  const promise = (async () => {
    try {
      const { getUserWatchedEpisodesCatalog } = await import(
        "@/lib/profile-playback.functions"
      );
      const serverCatalog = await getUserWatchedEpisodesCatalog();
      if (
        requestEpoch === watchedSyncEpoch &&
        activeWatchedSyncUserId === userId &&
        useHikariStore.getState().currentUserId === userId
      ) {
        useHikariStore.setState((s) => ({
          watchedEpisodes: serverCatalog,
          userWatchedEpisodes: {
            ...(s.userWatchedEpisodes ?? {}),
            [userId]: serverCatalog,
          },
        }));
        syncedCatalogUsers.add(userId);
      }
    } catch (err) {
      console.warn(
        "[Hikari] Falha não impeditiva ao sincronizar progresso com o servidor:",
        err,
      );
    } finally {
      if (inFlightCatalogWatchedSync.get(userId) === flightRef) {
        inFlightCatalogWatchedSync.delete(userId);
      }
    }
  })();

  flightRef = promise;
  inFlightCatalogWatchedSync.set(userId, promise);
  return promise;
}

let ensureCatalogPromise: Promise<void> | null = null;

/**
 * Garante que o catálogo de animes esteja carregado no store.
 * Protegido contra execuções concorrentes ou duplicadas.
 * Remove de watchedEpisodes animes que não existem no catálogo carregado.
 */
export function ensureCatalogLoaded(): Promise<void> {
  if (typeof window === "undefined") {
    return Promise.resolve();
  }

  if (ensureCatalogPromise) {
    return ensureCatalogPromise;
  }

  ensureCatalogPromise = (async () => {
    try {
      // 1. Tentar ler do IndexedDB (ou fallback configurado em catalog-storage)
      let animes = await loadAnimes();

      // 2. Se o IndexedDB estiver vazio, tentar migrar dados legados de hikari-catalog-v1
      if (animes.length === 0) {
        const legacy = initialLegacyCatalog ?? captureLegacyCatalogFromLocalStorage();
        if (legacy && legacy.length > 0) {
          console.log(`[Hikari] Migrando ${legacy.length} animes legados para o IndexedDB...`);
          animes = legacy;
          scheduleSave(animes);
          // Aguarda confirmação da gravação antes de finalizar
          await flushAnimes();
        }
      }

      // Garante a remoção definitiva da chave legada hikari-catalog-v1 do localStorage
      try {
        window.localStorage.removeItem(LEGACY_CATALOG_STORAGE_KEY);
      } catch {
        // ignore
      }

      // Poda chaves de progresso antigas para manter o localStorage dentro da cota
      const stateSnapshot = useHikariStore.getState();
      pruneProgressKeys([
        ...stateSnapshot.myList,
        ...stateSnapshot.continueWatching.map((c) => c.animeId),
      ]);

      // 3. Atualizar store Zustand em memória sem sobrescrever animes já populados em memória quando IndexedDB retorna vazio
      const inMemoryAnimes = useHikariStore.getState().animes;
      const finalAnimes =
        animes.length > 0
          ? animes
          : Array.isArray(inMemoryAnimes) && inMemoryAnimes.length > 0
            ? inMemoryAnimes
            : [];
      if (
        finalAnimes.length > 0 &&
        !(initialLegacyCatalog && finalAnimes === initialLegacyCatalog)
      ) {
        markCatalogPersistedRef(finalAnimes);
      }
      useHikariStore.setState({
        animes: finalAnimes,
        hydrated: true,
      });

      // 4. Limpeza de progresso órfão local (somente anônimo — usuários autenticados usam IDs autoritativos do servidor)
      const currentState = useHikariStore.getState();
      if (finalAnimes.length > 0 && !currentState.currentUserId) {
        const validIds = new Set(finalAnimes.map((a) => a.id));
        const currentWatched = currentState.anonymousWatchedEpisodes ?? {};
        let hasOrphan = false;
        const cleaned: Record<string, string[]> = {};

        for (const [aId, epIds] of Object.entries(currentWatched)) {
          if (validIds.has(aId)) {
            cleaned[aId] = epIds;
          } else {
            hasOrphan = true;
          }
        }

        if (hasOrphan) {
          useHikariStore.setState((s) => ({
            watchedEpisodes: s.currentUserId ? s.watchedEpisodes : cleaned,
            anonymousWatchedEpisodes: cleaned,
          }));
        }
      }
    } catch (err) {
      console.warn("[Hikari] Erro ao carregar catálogo:", err);
      useHikariStore.setState({ hydrated: true });
    }
  })();

  return ensureCatalogPromise;
}

if (typeof window !== "undefined") {
  const persistApi = useHikariStore.persist;

  // Carregar catálogo após hidratação do persist ou imediatamente
  persistApi.onFinishHydration(() => {
    void ensureCatalogLoaded();
  });

  if (persistApi.hasHydrated()) {
    void ensureCatalogLoaded();
  } else {
    void ensureCatalogLoaded();
  }

  // Subscriber para mudanças na referência de state.animes
  let prevAnimes = useHikariStore.getState().animes;
  useHikariStore.subscribe((state) => {
    if (state.animes !== prevAnimes) {
      prevAnimes = state.animes;
      // Somente agenda gravação se a hidratação já tiver ocorrido
      if (state.hydrated) {
        scheduleSave(state.animes);
      }
    }
  });
}

function isTransientLocalOrTempId(id: string | undefined | null): boolean {
  const trimmed = typeof id === "string" ? id.trim().toLowerCase() : "";
  return (
    !trimmed ||
    trimmed === "new" ||
    trimmed.startsWith("local-") ||
    trimmed.startsWith("temp-")
  );
}

function mergeLocalAnimePreservingMediaFlags(
  prev: LocalAnime,
  incoming: LocalAnime,
): LocalAnime {
  const resolvedShowInRecent =
    typeof incoming.showInRecent === "boolean"
      ? incoming.showInRecent
      : typeof prev.showInRecent === "boolean"
        ? prev.showInRecent
        : undefined;
  const merged: LocalAnime = {
    ...prev,
    ...incoming,
    id: prev.id,
    coverExplicitlyEdited:
      typeof incoming.coverExplicitlyEdited === "boolean"
        ? incoming.coverExplicitlyEdited
        : prev.coverExplicitlyEdited,
    bannerExplicitlyEdited:
      typeof incoming.bannerExplicitlyEdited === "boolean"
        ? incoming.bannerExplicitlyEdited
        : prev.bannerExplicitlyEdited,
    ...(typeof resolvedShowInRecent === "boolean"
      ? { showInRecent: resolvedShowInRecent }
      : {}),
  };
  if (typeof resolvedShowInRecent !== "boolean") {
    delete merged.showInRecent;
  }
  return merged;
}

export type OverlaySlimOptions<T> = {
  includeExtras?: boolean | ((local: LocalAnime) => boolean);
  mapMatched?: (mappedItem: T, remoteItem: T, local: LocalAnime) => T;
};

export function overlaySlim<
  T extends {
    id: string;
    anilistId?: number;
  },
>(
  remote: T[],
  locals: LocalAnime[],
  toLocalItem: (l: LocalAnime) => T,
  options?: OverlaySlimOptions<T>,
): T[] {
  const hiddenAnilist = new Set(
    locals
      .filter((a) => a.hidden && a.anilistId)
      .map((a) => a.anilistId as number),
  );
  const hiddenIds = new Set(
    locals.filter((a) => a.hidden).map((a) => a.id),
  );

  const isDubbed = (a: LocalAnime) =>
    Boolean(a.duplicateOfId?.trim()) ||
    /\b(dub|dublado|dublada)\b/i.test(`${a.titleRomaji} ${a.titleEnglish} ${a.titleNative}`);

  const usedLocalIds = new Set<string>();
  const matchedNonDubAnilistIds = new Set<number>();
  const mapMatched = options?.mapMatched;

  const buildMatchedItem = (remoteItem: T, local: LocalAnime): T => {
    usedLocalIds.add(local.id);
    if (local.anilistId && !isDubbed(local)) {
      matchedNonDubAnilistIds.add(local.anilistId);
    }
    if (remoteItem.anilistId && !isDubbed(local)) {
      matchedNonDubAnilistIds.add(remoteItem.anilistId);
    }

    const rawItem = toLocalItem(local) as T & {
      hasEpisode?: boolean;
      isDubbed?: boolean;
      cover?: string;
      banner?: string;
    };
    const remoteMedia = remoteItem as T & {
      hasEpisode?: boolean;
      isDubbed?: boolean;
      cover?: string;
      banner?: string;
    };

    const remoteHasEp = remoteMedia.hasEpisode;
    const remoteIsDubbed = remoteMedia.isDubbed;
    const preserveRemoteDubbed =
      !hasLocalPublishedEpisodes(local.seasons) &&
      typeof remoteIsDubbed === "boolean" &&
      typeof rawItem.isDubbed !== "boolean";

    // Preservar sempre o ID canônico público remoto frente a IDs temporários/locais ("local-*", "temp-*", "new", "")
    const preservedId =
      !isTransientLocalOrTempId(remoteItem.id) &&
      isTransientLocalOrTempId(rawItem.id)
        ? remoteItem.id
        : rawItem.id;

    // Precedência independente por campo baseada exclusivamente nas flags explícitas (sem heurísticas de datas)
    const cleanLocalCover =
      typeof rawItem.cover === "string" ? rawItem.cover.trim() : "";
    const cleanRemoteCover =
      typeof remoteMedia.cover === "string" ? remoteMedia.cover.trim() : "";
    const resolvedCover =
      local.coverExplicitlyEdited === true
        ? cleanLocalCover
          ? rawItem.cover
          : (remoteMedia.cover ?? rawItem.cover)
        : cleanRemoteCover
          ? remoteMedia.cover
          : rawItem.cover;

    const cleanLocalBanner =
      typeof rawItem.banner === "string" ? rawItem.banner.trim() : "";
    const cleanRemoteBanner =
      typeof remoteMedia.banner === "string" ? remoteMedia.banner.trim() : "";
    const resolvedBanner =
      local.bannerExplicitlyEdited === true
        ? cleanLocalBanner
          ? rawItem.banner
          : (remoteMedia.banner ?? rawItem.banner)
        : cleanRemoteBanner
          ? remoteMedia.banner
          : rawItem.banner;

    const item = {
      ...rawItem,
      id: preservedId,
      ...(resolvedCover !== undefined ? { cover: resolvedCover } : {}),
      ...(resolvedBanner !== undefined ? { banner: resolvedBanner } : {}),
      ...(typeof remoteHasEp === "boolean" || typeof rawItem.hasEpisode === "boolean"
        ? { hasEpisode: Boolean(remoteHasEp || rawItem.hasEpisode) }
        : {}),
      ...(preserveRemoteDubbed ? { isDubbed: remoteIsDubbed } : {}),
    } as T;

    return mapMatched ? mapMatched(item, remoteItem, local) : item;
  };

  const mapped = remote
    .filter(
      (r) =>
        !hiddenIds.has(r.id) &&
        (!r.anilistId || !hiddenAnilist.has(r.anilistId)),
    )
    .map((r) => {
      // 1. Direct ID match
      const direct = locals.find(
        (a) => !a.hidden && !usedLocalIds.has(a.id) && a.id === r.id,
      );
      if (direct) {
        return buildMatchedItem(r, direct);
      }

      // 2. AniList ID match: only merge non-dubbed local anime onto canonical non-duplicate remote entries
      const remoteDuplicateOfId = (r as T & { duplicateOfId?: string | null }).duplicateOfId;
      if (r.anilistId && !remoteDuplicateOfId) {
        const aniLocal = locals.find(
          (a) =>
            !a.hidden &&
            !usedLocalIds.has(a.id) &&
            a.anilistId === r.anilistId &&
            !isDubbed(a),
        );

        if (aniLocal) {
          return buildMatchedItem(r, aniLocal);
        }
      }

      return r;
    });

  const remoteIds = new Set(mapped.map((m) => m.id));
  const includeExtras = options?.includeExtras ?? true;

  const extras =
    includeExtras === false
      ? []
      : locals
          .filter(
            (a) =>
              !a.hidden &&
              !usedLocalIds.has(a.id) &&
              !remoteIds.has(a.id) &&
              !(a.anilistId && !isDubbed(a) && matchedNonDubAnilistIds.has(a.anilistId)) &&
              (includeExtras === true || includeExtras(a)),
          )
          .map(toLocalItem);

  return [...extras, ...mapped];
}
