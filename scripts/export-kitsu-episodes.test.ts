import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  exportKitsuEpisodes,
  type KitsuEpisodesAnimePage,
  type KitsuEpisodesClient,
} from "./export-kitsu-episodes";
import type { KitsuResource } from "../src/lib/kitsu-import/types";

function anime(id: string): KitsuResource {
  return {
    id,
    type: "anime",
    attributes: { canonicalTitle: `Anime ${id}` },
    relationships: {},
  };
}

function listing(items: KitsuResource[], totalCount = items.length): KitsuEpisodesAnimePage {
  return {
    items: items as KitsuEpisodesAnimePage["items"],
    included: [],
    nextUrl: null,
    totalCount,
    incompleteResponse: false,
  };
}

const episode = (id: string, number: number): KitsuResource => ({
  id,
  type: "episodes",
  attributes: {
    number,
    seasonNumber: 1,
    canonicalTitle: `Episode ${number}`,
    length: 24,
    airdate: "2024-01-01",
  },
});

function fakeClient(
  page: KitsuEpisodesAnimePage,
  options: { incomplete?: boolean; episodes?: KitsuResource[]; failAnimeIds?: number[] } = {},
): KitsuEpisodesClient {
  return {
    async fetchAnimePage() { return page; },
    async fetchAnimeEpisodes(id) {
      if (options.failAnimeIds?.includes(id)) throw new Error(`falha simulada no anime ${id}`);
      const incomplete = options.incomplete ?? false;
      return {
        episodes: (options.episodes ?? [episode("ep-1", 1)]) as KitsuResource[],
        pagesFetched: 1,
        truncated: incomplete,
        incompleteResponse: incomplete,
        maxPagesReachedWithoutEndConfirmation: false,
        recoveredFailures: 0,
        nextUrl: null,
      };
    },
    getStats() {
      return { pagesFetched: 2, recoveredFailures: 0, unrecoveredFailures: 0 };
    },
  };
}

test("exporta temporadas, episódios normalizados e recursos Kitsu brutos em JSONL", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kitsu-episodes-"));
  try {
    const manifest = await exportKitsuEpisodes({
      client: fakeClient(listing([anime("1")])),
      outputDir: dir,
      now: () => new Date("2026-01-01T00:00:00.000Z"),
    });
    assert.equal(manifest.animeRecords, 1);
    assert.equal(manifest.paginationComplete, true);
    assert.equal(manifest.records.seasons, 1);
    assert.equal(manifest.records.episodes, 1);
    assert.equal(manifest.records["kitsu-episodes"], 1);

    const seasons = (await readFile(join(dir, "seasons.jsonl"), "utf8")).trim().split("\n");
    const episodes = (await readFile(join(dir, "episodes.jsonl"), "utf8")).trim().split("\n");
    const rawEpisodes = (await readFile(join(dir, "kitsu-episodes.jsonl"), "utf8")).trim().split("\n");
    assert.equal(JSON.parse(seasons[0]!).number, 1);
    assert.equal(JSON.parse(episodes[0]!).id, "kitsu-ep-1-ep-1");
    assert.equal(JSON.parse(rawEpisodes[0]!).kitsuEpisodeId, "ep-1");
    assert.equal((await readdir(dir)).length, 5);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});


test("preserva temporadas distintas e episódios com a mesma numeração", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kitsu-episodes-multiple-seasons-"));
  try {
    const manifest = await exportKitsuEpisodes({
      client: fakeClient(listing([anime("42")]), {
        episodes: [
          { ...episode("s1-ep1", 1), attributes: { ...episode("s1-ep1", 1).attributes, seasonNumber: 1 } },
          { ...episode("s2-ep1", 1), attributes: { ...episode("s2-ep1", 1).attributes, seasonNumber: 2 } },
          { ...episode("s2-ep2", 2), attributes: { ...episode("s2-ep2", 2).attributes, seasonNumber: 2 } },
        ],
      }),
      outputDir: dir,
    });
    assert.equal(manifest.records.seasons, 2);
    assert.equal(manifest.records.episodes, 3);
    const seasons = (await readFile(join(dir, "seasons.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    const episodes = (await readFile(join(dir, "episodes.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(seasons.map((season) => season.number), [1, 2]);
    assert.deepEqual(episodes.map((item) => [item.seasonNumber, item.number]), [[1, 1], [2, 1], [2, 2]]);
    assert.equal(new Set(episodes.map((item) => item.id)).size, 3);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("usa relativeNumber somente para resolver colisões no number primário", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kitsu-episodes-relative-number-"));
  try {
    const manifest = await exportKitsuEpisodes({
      client: fakeClient(listing([anime("59")]), {
        episodes: [
          {
            id: "1909",
            type: "episodes",
            attributes: {
              number: 39,
              relativeNumber: 38,
              seasonNumber: 1,
              canonicalTitle: "The Newtype: Challia Bull",
              airdate: "1979-12-22",
            },
          },
          {
            id: "1910",
            type: "episodes",
            attributes: {
              number: 39,
              relativeNumber: 39,
              seasonNumber: 1,
              canonicalTitle: "The Newtype: Challia Bull",
              airdate: "1979-12-29",
            },
          },
        ],
      }),
      outputDir: dir,
    });
    assert.equal(manifest.records.episodes, 2);
    const episodes = (await readFile(join(dir, "episodes.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      episodes.map((item) => [item.id, item.number, item.publishedAt]),
      [
        ["kitsu-ep-59-1909", 38, "1979-12-22"],
        ["kitsu-ep-59-1910", 39, "1979-12-29"],
      ],
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("preserva number quando relativeNumber diverge sem colisão (Yu Yu Hakusho)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kitsu-episodes-yuyu-relative-number-"));
  try {
    const manifest = await exportKitsuEpisodes({
      client: fakeClient(listing([anime("359")]), {
        episodes: [
          {
            id: "9397",
            type: "episodes",
            attributes: {
              number: 1,
              relativeNumber: 1,
              seasonNumber: 0,
              canonicalTitle: "Surprised to be Dead",
              airdate: "1993-07-10",
            },
          },
          {
            id: "168547",
            type: "episodes",
            attributes: {
              number: 6,
              relativeNumber: 1,
              seasonNumber: 1,
              canonicalTitle: "The Three Youkai! Hiei, Kurama, Gouki",
              airdate: "1992-10-10",
            },
          },
        ],
      }),
      outputDir: dir,
    });
    assert.equal(manifest.records.episodes, 2);
    const episodes = (await readFile(join(dir, "episodes.jsonl"), "utf8"))
      .trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(
      episodes.map((item) => [item.id, item.seasonNumber, item.number]),
      [
        ["kitsu-ep-359-9397", 1, 1],
        ["kitsu-ep-359-168547", 1, 6],
      ],
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("normaliza seasonNumber zero para temporada 1 e preserva o recurso Kitsu bruto", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kitsu-episodes-season-zero-"));
  try {
    const cases = [
      { id: "ep-zero", number: 1, seasonNumber: 0, expectedSeason: 1 },
      { id: "ep-null", number: 2, seasonNumber: null, expectedSeason: 1 },
      { id: "ep-undefined", number: 3, seasonNumber: undefined, expectedSeason: 1 },
      { id: "ep-season-1", number: 4, seasonNumber: 1, expectedSeason: 1 },
      { id: "ep-season-2", number: 5, seasonNumber: 2, expectedSeason: 2 },
    ];
    const manifest = await exportKitsuEpisodes({
      client: fakeClient(listing([anime("359")]), {
        episodes: cases.map(({ id, number, seasonNumber }) => ({
          ...episode(id, number),
          attributes: { ...episode(id, number).attributes, seasonNumber },
        })),
      }),
      outputDir: dir,
    });
    assert.equal(manifest.records.episodes, cases.length);
    const episodes = (await readFile(join(dir, "episodes.jsonl"), "utf8"))
      .trim().split("\n").map((line) => JSON.parse(line));
    const rawEpisodes = (await readFile(join(dir, "kitsu-episodes.jsonl"), "utf8"))
      .trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(
      episodes.map((item) => [item.id, item.seasonNumber]),
      cases.map((item) => [`kitsu-ep-359-${item.id}`, item.expectedSeason]),
    );
    const rawZero = rawEpisodes.find((item) => item.kitsuEpisodeId === "ep-zero");
    assert.equal(rawZero.resource.attributes.seasonNumber, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("preserva episódios com seasonNumber inválido no JSONL bruto sem bloquear o pacote", async () => {
  for (const invalidSeason of [-1, 1.5, Number.NaN, "zero"]) {
    const dir = await mkdtemp(join(tmpdir(), "kitsu-episodes-invalid-season-"));
    try {
      const invalidEpisode = {
        ...episode("ep-invalid-season", 1),
        attributes: {
          ...episode("ep-invalid-season", 1).attributes,
          seasonNumber: invalidSeason,
        },
      } as unknown as KitsuResource;
      const manifest = await exportKitsuEpisodes({
        client: fakeClient(listing([anime("359")]), { episodes: [invalidEpisode] }),
        outputDir: dir,
      });
      assert.equal(manifest.records.episodes, 0);
      assert.equal(manifest.records["kitsu-episodes"], 1);
      assert.equal(manifest.warningCount, 1);
      const raw = (await readFile(join(dir, "kitsu-episodes.jsonl"), "utf8")).trim().split("\n");
      assert.equal(JSON.parse(raw[0]!).resource.id, "ep-invalid-season");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test("preserva ambos os episódios quando há colisão sem desempate seguro", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kitsu-episodes-season-conflict-"));
  try {
    const manifest = await exportKitsuEpisodes({
      client: fakeClient(listing([anime("42")]), {
        episodes: [
          { ...episode("ep-a", 1), attributes: { ...episode("ep-a", 1).attributes, seasonNumber: 2 } },
          { ...episode("ep-b", 1), attributes: { ...episode("ep-b", 1).attributes, seasonNumber: 2 } },
        ],
      }),
      outputDir: dir,
    });
    assert.equal(manifest.records.episodes, 2);
    assert.equal(manifest.records["kitsu-episodes"], 2);
    assert.equal(manifest.warningCount, 2);
    const episodes = (await readFile(join(dir, "episodes.jsonl"), "utf8"))
      .trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(episodes.map((item) => [item.id, item.seasonNumber, item.number]), [
      ["kitsu-ep-42-ep-a", 2, 1],
      ["kitsu-ep-42-ep-b", 2, 1],
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("registra paginação incompleta como pendência retomável sem abortar o pacote", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kitsu-episodes-incomplete-"));
  try {
    const manifest = await exportKitsuEpisodes({
      client: fakeClient(listing([anime("1")]), { incomplete: true }),
      outputDir: dir,
    });
    assert.equal(manifest.exportComplete, false);
    assert.equal(manifest.paginationComplete, false);
    assert.equal(manifest.failedAnime.length, 1);
    assert.match(manifest.failedAnime[0]!.error, /Coleta incompleta de episódios/);
    assert.equal(manifest.records.episodes, 0);
    assert.equal((await readdir(dir)).some((name) => name.endsWith(".tmp")), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("repete a listagem quando meta.count muda e processa apenas o snapshot estável", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kitsu-episodes-listing-retry-"));
  try {
    const first = listing([anime("1")], 1);
    first.nextUrl = "https://kitsu.io/api/edge/anime?page[offset]=20";
    const changed = listing([anime("2")], 2);
    const stableSecond = listing([anime("2")], 2);
    const pages = [first, changed, { ...first, totalCount: 2 }, stableSecond];
    let pageCall = 0;
    const client: KitsuEpisodesClient = {
      async fetchAnimePage() { return pages[pageCall++]!; },
      async fetchAnimeEpisodes(id) {
        return { episodes: [episode(`ep-${id}`, 1)], pagesFetched: 1, truncated: false,
          incompleteResponse: false, maxPagesReachedWithoutEndConfirmation: false,
          recoveredFailures: 0, nextUrl: null };
      },
      getStats() { return { pagesFetched: 6, recoveredFailures: 0, unrecoveredFailures: 0 }; },
    };
    const manifest = await exportKitsuEpisodes({ client, outputDir: dir });
    assert.equal(manifest.animeRecords, 2);
    assert.equal(manifest.expectedAnimeCount, 2);
    assert.equal(manifest.animeListRetries, 1);
    assert.equal(manifest.animePagesFetched, 4);
    assert.equal(pageCall, 4);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("bloqueia divergência entre meta.count e animes processados", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kitsu-episodes-count-"));
  try {
    await assert.rejects(
      exportKitsuEpisodes({
        client: fakeClient(listing([anime("1")], 2)),
        outputDir: dir,
      }),
      /Listagem de animes instável após 3 tentativas/,
    );
    await assert.rejects(readFile(join(dir, "manifest.json")));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("deduplica recursos Kitsu repetidos sem duplicar a saída", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kitsu-episodes-duplicates-"));
  try {
    const manifest = await exportKitsuEpisodes({
      client: fakeClient(listing([anime("1")]), {
        episodes: [episode("ep-1", 1), episode("ep-1", 1)],
      }),
      outputDir: dir,
    });
    assert.equal(manifest.duplicateRecords["kitsu-episodes"], 1);
    assert.equal(manifest.records["kitsu-episodes"], 1);
    assert.equal(manifest.records.episodes, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("preserva recursos Kitsu com ID duplicado e conteúdo conflitante no JSONL bruto", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kitsu-episodes-conflict-"));
  try {
    const manifest = await exportKitsuEpisodes({
      client: fakeClient(listing([anime("1")]), {
        episodes: [episode("ep-1", 1), episode("ep-1", 2)],
      }),
      outputDir: dir,
    });
    assert.equal(manifest.animeRecords, 0);
    assert.equal(manifest.exportComplete, false);
    assert.equal(manifest.failedAnime.length, 1);
    assert.match(manifest.failedAnime[0]!.error, /Registro duplicado conflitante em kitsu-episodes/);
    assert.equal(manifest.records["kitsu-episodes"], 2);
    const raw = (await readFile(join(dir, "kitsu-episodes.jsonl"), "utf8"))
      .trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(raw.map((entry) => entry.resource.attributes.number), [1, 2]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});


test("continua a exportação quando um anime falha e registra somente esse anime para retomada", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kitsu-episodes-partial-"));
  try {
    const manifest = await exportKitsuEpisodes({
      client: fakeClient(listing([anime("1"), anime("2")], 2), { failAnimeIds: [2] }),
      outputDir: dir,
    });
    assert.equal(manifest.animeRecords, 1);
    assert.equal(manifest.exportComplete, false);
    assert.equal(manifest.paginationComplete, false);
    assert.deepEqual(manifest.processedAnimeIds, ["1"]);
    assert.deepEqual(manifest.failedAnime.map((entry) => entry.animeId), ["2"]);
    assert.equal(manifest.records.episodes, 1);
    const episodes = (await readFile(join(dir, "episodes.jsonl"), "utf8")).trim().split("\\n");
    assert.equal(episodes.length, 1);
    const checkpoint = JSON.parse(await readFile(join(dir, "checkpoint.json"), "utf8"));
    assert.deepEqual(checkpoint.allAnimeIds, ["1", "2"]);
    assert.deepEqual(checkpoint.processedAnimeIds, ["1"]);
    assert.deepEqual(checkpoint.failedAnime.map((entry: { animeId: string }) => entry.animeId), ["2"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
