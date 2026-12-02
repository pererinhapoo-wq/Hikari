export interface HeroTransition {
  fromIndex: number;
  toIndex: number;
  direction: "next" | "prev";
}

export function clampHeroIndex(index: number, total: number): number {
  if (!Number.isFinite(total) || total <= 0) return 0;
  if (!Number.isFinite(index) || index < 0) return 0;
  return Math.min(Math.floor(index), total - 1);
}

export function areHeroIdListsEqual(
  a: readonly string[],
  b: readonly string[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function areHeroTransitionsEqual(
  a: HeroTransition | null,
  b: HeroTransition | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.fromIndex === b.fromIndex &&
    a.toIndex === b.toIndex &&
    a.direction === b.direction
  );
}

export function sanitizeHeroTransition(
  transition: HeroTransition | null,
  total: number,
): HeroTransition | null {
  if (!transition || total < 2) return null;
  if (
    transition.fromIndex < 0 ||
    transition.fromIndex >= total ||
    transition.toIndex < 0 ||
    transition.toIndex >= total ||
    transition.fromIndex === transition.toIndex
  ) {
    return null;
  }
  return transition;
}

/**
 * Reconcilia o índice ativo e a transição em andamento quando a lista de slides do Hero muda.
 * - Preserva o anime atualmente visível pelo ID quando ele continua na nova lista.
 * - Remapeia ou finaliza com segurança transições em andamento sem permitir índices fora dos limites.
 */
export function reconcileHeroRotationState(params: {
  prevIds: readonly string[];
  nextIds: readonly string[];
  index: number;
  transitioning: HeroTransition | null;
}): {
  index: number;
  transitioning: HeroTransition | null;
} {
  const { prevIds, nextIds, index, transitioning } = params;
  const total = nextIds.length;

  if (total === 0) {
    return { index: 0, transitioning: null };
  }

  if (areHeroIdListsEqual(prevIds, nextIds)) {
    const safeTransition = sanitizeHeroTransition(transitioning, total);
    return {
      index: safeTransition
        ? safeTransition.fromIndex
        : clampHeroIndex(index, total),
      transitioning: safeTransition,
    };
  }

  if (
    transitioning &&
    transitioning.fromIndex >= 0 &&
    transitioning.fromIndex < prevIds.length &&
    transitioning.toIndex >= 0 &&
    transitioning.toIndex < prevIds.length
  ) {
    const fromId = prevIds[transitioning.fromIndex];
    const toId = prevIds[transitioning.toIndex];
    const nextFromIdx = fromId !== undefined ? nextIds.indexOf(fromId) : -1;
    const nextToIdx = toId !== undefined ? nextIds.indexOf(toId) : -1;

    if (
      total >= 2 &&
      nextFromIdx !== -1 &&
      nextToIdx !== -1 &&
      nextFromIdx !== nextToIdx
    ) {
      return {
        index: nextFromIdx,
        transitioning: {
          fromIndex: nextFromIdx,
          toIndex: nextToIdx,
          direction: transitioning.direction,
        },
      };
    }

    if (nextToIdx !== -1) {
      return { index: nextToIdx, transitioning: null };
    }

    if (nextFromIdx !== -1) {
      return { index: nextFromIdx, transitioning: null };
    }

    return {
      index: clampHeroIndex(transitioning.toIndex, total),
      transitioning: null,
    };
  }

  const currentId =
    index >= 0 && index < prevIds.length ? prevIds[index] : undefined;
  const preservedIndex =
    currentId !== undefined ? nextIds.indexOf(currentId) : -1;

  if (preservedIndex !== -1) {
    return { index: preservedIndex, transitioning: null };
  }

  return {
    index: clampHeroIndex(index, total),
    transitioning: null,
  };
}
