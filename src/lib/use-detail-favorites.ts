import { useCallback, useEffect, useState } from "react";

const STORAGE_KEY = "hikari:anime-detail-favorites:v1";

export type DetailFavoriteKind = "anime" | "character" | "dublador" | "staff";

export interface DetailFavoriteMap {
  [compositeKey: string]: boolean;
}

function makeKey(kind: DetailFavoriteKind, id: string | number): string {
  return `${kind}:${String(id)}`;
}

function readStoredFavorites(): DetailFavoriteMap {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as DetailFavoriteMap) : {};
  } catch {
    return {};
  }
}

function writeStoredFavorites(next: DetailFavoriteMap): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // ignore storage quota errors
  }
}

/**
 * Local persistent favorite state for anime details preview cards (anime, characters, voice actors, staff).
 * Uses localStorage so toggles persist across reloads without mutating backend databases.
 */
export function useDetailFavorites() {
  const [favorites, setFavorites] = useState<DetailFavoriteMap>({});

  useEffect(() => {
    setFavorites(readStoredFavorites());
  }, []);

  const isFavorite = useCallback(
    (kind: DetailFavoriteKind, id: string | number) => {
      return Boolean(favorites[makeKey(kind, id)]);
    },
    [favorites],
  );

  const toggleFavorite = useCallback((kind: DetailFavoriteKind, id: string | number) => {
    const key = makeKey(kind, id);
    let nextValue = false;
    setFavorites((prev) => {
      nextValue = !prev[key];
      const next = { ...prev };
      if (nextValue) {
        next[key] = true;
      } else {
        delete next[key];
      }
      writeStoredFavorites(next);
      return next;
    });
    return nextValue;
  }, []);

  return { isFavorite, toggleFavorite };
}
