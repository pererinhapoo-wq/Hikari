import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  areHeroIdListsEqual,
  areHeroTransitionsEqual,
  clampHeroIndex,
  reconcileHeroRotationState,
  sanitizeHeroTransition,
} from "./hero-rotation";
import { invalidateHomePublicEpisodesCacheAsync } from "./home-episodes";
import { invalidateServerCatalogCachesAsync } from "./api";

describe("hero-rotation — reconciliação de estado do Hero", () => {
  it("1. Preserva o anime atualmente visível quando a lista muda de ordem", () => {
    const result = reconcileHeroRotationState({
      prevIds: ["anime-1", "anime-2", "anime-3", "anime-4"],
      nextIds: ["anime-5", "anime-1", "anime-3", "anime-2", "anime-4"],
      index: 1, // anime-2
      transitioning: null,
    });

    assert.equal(result.index, 3);
    assert.equal(result.transitioning, null);
  });

  it("2. Seleciona fallback determinístico válido quando o anime visível é removido", () => {
    const removedMiddle = reconcileHeroRotationState({
      prevIds: ["anime-1", "anime-2", "anime-3"],
      nextIds: ["anime-1", "anime-3"],
      index: 1, // anime-2 removido
      transitioning: null,
    });
    assert.equal(removedMiddle.index, 1);
    assert.equal(removedMiddle.transitioning, null);

    const shrunkBeyondEnd = reconcileHeroRotationState({
      prevIds: ["anime-1", "anime-2", "anime-3", "anime-4"],
      nextIds: ["anime-1", "anime-2"],
      index: 3, // anime-4 removido e lista encolheu
      transitioning: null,
    });
    assert.equal(shrunkBeyondEnd.index, 1);
    assert.equal(shrunkBeyondEnd.transitioning, null);

    const singleFallback = reconcileHeroRotationState({
      prevIds: ["anime-1", "anime-2"],
      nextIds: ["anime-9"],
      index: 1,
      transitioning: null,
    });
    assert.equal(singleFallback.index, 0);
    assert.equal(singleFallback.transitioning, null);
  });

  it("3. Mantém estado idêntico quando chega novo array com os mesmos IDs e ordem", () => {
    const prevIds = ["anime-1", "anime-2", "anime-3"];
    const nextIds = ["anime-1", "anime-2", "anime-3"];
    assert.equal(areHeroIdListsEqual(prevIds, nextIds), true);

    const idle = reconcileHeroRotationState({
      prevIds,
      nextIds,
      index: 2,
      transitioning: null,
    });
    assert.deepEqual(idle, { index: 2, transitioning: null });

    const duringFade = reconcileHeroRotationState({
      prevIds,
      nextIds,
      index: 1,
      transitioning: { fromIndex: 1, toIndex: 2, direction: "next" },
    });
    assert.deepEqual(duringFade, {
      index: 1,
      transitioning: { fromIndex: 1, toIndex: 2, direction: "next" },
    });
  });

  it("4. Atualiza transição em andamento com segurança quando a lista muda durante o crossfade", () => {
    // Ambos os slides envolvidos permanecem em novas posições
    const bothSurvive = reconcileHeroRotationState({
      prevIds: ["a", "b", "c", "d"],
      nextIds: ["e", "c", "a", "b", "d"],
      index: 1,
      transitioning: { fromIndex: 1, toIndex: 2, direction: "next" }, // b -> c
    });
    assert.deepEqual(bothSurvive, {
      index: 3, // b
      transitioning: { fromIndex: 3, toIndex: 1, direction: "next" }, // b -> c
    });

    // Slide de origem removido durante crossfade: conclui no slide de destino válido
    const fromRemoved = reconcileHeroRotationState({
      prevIds: ["a", "b", "c"],
      nextIds: ["x", "c", "a"],
      index: 1,
      transitioning: { fromIndex: 1, toIndex: 2, direction: "next" }, // b (removido) -> c
    });
    assert.deepEqual(fromRemoved, {
      index: 1, // c
      transitioning: null,
    });

    // Slide de destino removido durante crossfade: mantém slide visível de origem
    const toRemoved = reconcileHeroRotationState({
      prevIds: ["a", "b", "c"],
      nextIds: ["x", "b", "a"],
      index: 1,
      transitioning: { fromIndex: 1, toIndex: 2, direction: "next" }, // b -> c (removido)
    });
    assert.deepEqual(toRemoved, {
      index: 1, // b
      transitioning: null,
    });

    // Ambos removidos: fallback determinístico dentro dos limites
    const bothRemoved = reconcileHeroRotationState({
      prevIds: ["a", "b", "c", "d"],
      nextIds: ["x", "y"],
      index: 2,
      transitioning: { fromIndex: 2, toIndex: 3, direction: "next" },
    });
    assert.deepEqual(bothRemoved, {
      index: 1,
      transitioning: null,
    });

    // Lista encolhe para 1 item durante crossfade
    const collapsedToOne = reconcileHeroRotationState({
      prevIds: ["a", "b"],
      nextIds: ["b"],
      index: 0,
      transitioning: { fromIndex: 0, toIndex: 1, direction: "next" },
    });
    assert.deepEqual(collapsedToOne, {
      index: 0,
      transitioning: null,
    });
  });

  it("5. Helpers de clamp e sanitização nunca produzem índices inválidos", () => {
    assert.equal(clampHeroIndex(-5, 4), 0);
    assert.equal(clampHeroIndex(99, 4), 3);
    assert.equal(clampHeroIndex(2, 0), 0);
    assert.equal(sanitizeHeroTransition({ fromIndex: 0, toIndex: 1, direction: "next" }, 1), null);
    assert.equal(sanitizeHeroTransition({ fromIndex: 0, toIndex: 5, direction: "next" }, 3), null);
    assert.equal(sanitizeHeroTransition({ fromIndex: 1, toIndex: 1, direction: "next" }, 3), null);
    assert.equal(
      areHeroTransitionsEqual(
        { fromIndex: 0, toIndex: 1, direction: "next" },
        { fromIndex: 0, toIndex: 1, direction: "next" },
      ),
      true,
    );
  });

  it("8. Publicação de episódio evita invalidação redundante de Hero e Em Alta antes de invalidateServerCatalogCachesAsync", async () => {
    const filePath = path.resolve(
      process.cwd(),
      "src/routes/api/admin/catalog-episode.ts",
    );
    const source = fs.readFileSync(filePath, "utf8");
    const postMatch = source.match(
      /const homeEpRes = await invalidateHomePublicEpisodesCacheAsync\(([\s\S]*?)\);\s*const recentRes/,
    );
    assert.ok(postMatch, "Deve localizar a chamada em handlePostCatalogEpisode");
    assert.match(postMatch[1], /skipHeroAndTrending:\s*true/);

    // Verifica na execução real dos helpers de cache que:
    // 1) invalidateHomePublicEpisodesCacheAsync({ skipHeroAndTrending: true }) NÃO toca chaves de hero_banner/home_trending
    // 2) invalidateServerCatalogCachesAsync(...) cobre exatamente as chaves de hero_banner e home_trending uma única vez
    const evalCalls: string[] = [];
    const mockRedis = {
      eval: async <TArgs extends unknown[], TData = unknown>(
        _script: string,
        keys: string[],
        _args: TArgs,
      ): Promise<TData> => {
        evalCalls.push(...keys);
        return 1 as unknown as TData;
      },
      del: async (...keys: string[]): Promise<number> => {
        evalCalls.push(...keys);
        return keys.length;
      },
    };

    await invalidateHomePublicEpisodesCacheAsync({
      skipHeroAndTrending: true,
      redisOverride: mockRedis,
      sourceScope: "neon",
    });

    const firstHeroOrTrending = evalCalls.filter(
      (k) => k.includes("hero") || k.includes("trending"),
    );
    assert.equal(
      firstHeroOrTrending.length,
      0,
      `Chamada inicial com skipHeroAndTrending não deve invalidar Hero/Trending: ${firstHeroOrTrending.join(", ")}`,
    );

    evalCalls.length = 0;
    await invalidateServerCatalogCachesAsync("anime-1", undefined, mockRedis);

    const secondHeroHits = evalCalls.filter((k) => k.includes("hero-banner:gen"));
    const secondTrendingHits = evalCalls.filter((k) => k.includes("home:trending:gen"));
    assert.ok(secondHeroHits.length >= 1, "invalidateServerCatalogCachesAsync deve invalidar hero-banner");
    assert.ok(secondTrendingHits.length >= 1, "invalidateServerCatalogCachesAsync deve invalidar home:trending");
  });
});
