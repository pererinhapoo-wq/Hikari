import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { exportKitsuEntities, type KitsuEntitiesClient, type KitsuEntitiesPage } from "./export-kitsu-entities";
import { KitsuApiClient } from "../src/lib/kitsu-import/kitsu-client.server";
import type { KitsuResource } from "../src/lib/kitsu-import/types";

function anime(id: string): KitsuResource {
  return { id, type: "anime", attributes: { canonicalTitle: `Anime ${id}` }, relationships: {} };
}

const character = { id: "10", type: "characters", attributes: { canonicalName: "Hero", names: { ja_jp: "ヒーロー" } } } as KitsuResource;
const person = { id: "20", type: "people", attributes: { name: "Voice Actor" } } as KitsuResource;
const casting = {
  id: "11",
  type: "castings",
  attributes: { locale: "ja_jp" },
  relationships: { person: { data: { id: "20", type: "people" } } },
} as KitsuResource;
const characterRelation = {
  id: "100",
  type: "animeCharacters",
  attributes: { role: "main" },
  relationships: {
    character: { data: { id: "10", type: "characters" } },
    voices: { data: [{ id: "11", type: "castings" }] },
  },
} as KitsuResource;
const staffRelation = {
  id: "200",
  type: "staff",
  attributes: { role: "Director" },
  relationships: { person: { data: { id: "20", type: "people" } } },
} as KitsuResource;
const studio = { id: "30", type: "companies", attributes: { name: "Example Studio" } } as KitsuResource;
const producer = { id: "31", type: "companies", attributes: { name: "Example Producer" } } as KitsuResource;
const productions = [
  { id: "300", type: "productions", attributes: { role: "studio" }, relationships: { company: { data: { id: "30", type: "companies" } } } },
  { id: "301", type: "productions", attributes: { role: "producer" }, relationships: { company: { data: { id: "31", type: "companies" } } } },
] as KitsuResource[];

function paginated(data: KitsuResource[], included: KitsuResource[] = []) {
  return {
    data,
    included,
    pagesFetched: 1,
    truncated: false,
    incompleteResponse: false,
    maxPagesReachedWithoutEndConfirmation: false,
    recoveredFailures: 0,
    nextUrl: null,
  };
}

function fakeClient(page: KitsuEntitiesPage, incomplete = false): KitsuEntitiesClient {
  return {
    async fetchAnimePage() { return page; },
    async fetchAnimeCharacters() {
      return { ...paginated([characterRelation], [character, casting, person]), incompleteResponse: incomplete, truncated: incomplete };
    },
    async fetchAnimeStaff() { return paginated([staffRelation], [person]); },
    async fetchAnimeProductions() { return paginated(productions, [studio, producer]); },
    getStats() { return { pagesFetched: 7, recoveredFailures: 0, unrecoveredFailures: 0 }; },
  };
}

function listing(items: KitsuResource[]): KitsuEntitiesPage {
  return {
    items: items as KitsuEntitiesPage["items"],
    included: [],
    nextUrl: null,
    totalCount: items.length,
    incompleteResponse: false,
  };
}

test("exporta entidades e relações em JSONL separados, deduplicando entidades globais", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kitsu-entities-"));
  try {
    const manifest = await exportKitsuEntities({
      client: fakeClient(listing([anime("1"), anime("2")])),
      outputDir: dir,
      now: () => new Date("2026-01-01T00:00:00.000Z"),
    });
    assert.equal(manifest.animeRecords, 2);
    assert.equal(manifest.paginationComplete, true);
    assert.equal(manifest.records.characters, 1);
    assert.equal(manifest.records.people, 1);
    assert.equal(manifest.records.studios, 1);
    assert.equal(manifest.records.companies, 1);
    assert.equal(manifest.records["anime-characters"], 2);
    assert.equal(manifest.records["character-voice-actors"], 2);
    assert.equal(manifest.records["anime-staff"], 2);
    assert.equal(manifest.records["anime-studios"], 2);
    assert.equal(manifest.records["anime-companies"], 2);
    const characterRows = (await readFile(join(dir, "characters.jsonl"), "utf8")).trim().split("\n");
    assert.equal(JSON.parse(characterRows[0]).id, "kitsu-char-10");
    assert.equal((await readFile(join(dir, "people.jsonl"), "utf8")).trim().length > 0, true);
    const manifestFile = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"));
    assert.equal(manifestFile.files.characters.sha256, manifest.files.characters.sha256);
    assert.equal((await readdir(dir)).length, 10);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("bloqueia relações incompletas e não publica manifesto", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kitsu-entities-incomplete-"));
  try {
    await assert.rejects(
      exportKitsuEntities({
        client: fakeClient(listing([anime("1")]), true),
        outputDir: dir,
      }),
      /Coleta incompleta de characters/,
    );
    await assert.rejects(readFile(join(dir, "manifest.json")));
    assert.equal((await readdir(dir)).some((name) => name.endsWith(".tmp")), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("bloqueia divergência entre meta.count e animes processados", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kitsu-entities-count-"));
  try {
    await assert.rejects(
      exportKitsuEntities({
        client: fakeClient({ ...listing([anime("1")]), totalCount: 2 }),
        outputDir: dir,
      }),
      /Coleta incompleta: Kitsu informou 2 animes/,
    );
    await assert.rejects(readFile(join(dir, "manifest.json")));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});


test("continua paginação de relações por meta.count quando links.next é omitido", async () => {
  const requestedOffsets: string[] = [];
  const client = new KitsuApiClient({
    minDelayMs: 0,
    fetchImpl: async (input) => {
      const url = new URL(String(input));
      requestedOffsets.push(url.searchParams.get("page[offset]") ?? "0");
      const offset = Number(url.searchParams.get("page[offset]") ?? 0);
      const data = Array.from({ length: offset === 0 ? 20 : 5 }, (_, index) => ({
        id: String(offset + index + 1),
        type: "animeCharacters",
      }));
      return new Response(JSON.stringify({ data, meta: { count: 25 } }), {
        status: 200,
        headers: { "content-type": "application/vnd.api+json" },
      });
    },
  });

  const result = await client.fetchAnimeCharacters(22);
  assert.deepEqual(requestedOffsets, ["0", "20"]);
  assert.equal(result.pagesFetched, 2);
  assert.equal(result.data.length, 25);
  assert.equal(result.truncated, false);
  assert.equal(result.incompleteResponse, false);
  assert.equal(result.nextUrl, null);
});

test("não presume fim da paginação de relações sem links.next nem meta.count", async () => {
  const client = new KitsuApiClient({
    minDelayMs: 0,
    fetchImpl: async () => new Response(JSON.stringify({
      data: [{ id: "1", type: "animeCharacters" }],
    }), {
      status: 200,
      headers: { "content-type": "application/vnd.api+json" },
    }),
  });

  const result = await client.fetchAnimeCharacters(22);
  assert.equal(result.incompleteResponse, true);
  assert.equal(result.truncated, true);
});


test("repete respostas HTTP 503 e recupera a consulta Kitsu", async () => {
  let attempts = 0;
  const client = new KitsuApiClient({
    minDelayMs: 0,
    maxRetries: 2,
    baseBackoffMs: 1,
    sleepImpl: async () => {},
    fetchImpl: async () => {
      attempts += 1;
      if (attempts <= 2) {
        return new Response("temporarily unavailable", { status: 503 });
      }
      return new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { "content-type": "application/vnd.api+json" },
      });
    },
  });

  const response = await client.getJson("/anime/8381/staff");
  assert.deepEqual(response.data, []);
  assert.equal(attempts, 3);
  assert.equal(client.getStats().recoveredFailures, 1);
  assert.equal(client.getStats().unrecoveredFailures, 0);
});

test("encerra com erro explícito após esgotar tentativas HTTP 503", async () => {
  let attempts = 0;
  const client = new KitsuApiClient({
    minDelayMs: 0,
    maxRetries: 2,
    baseBackoffMs: 1,
    sleepImpl: async () => {},
    fetchImpl: async () => {
      attempts += 1;
      return new Response("temporarily unavailable", { status: 503 });
    },
  });

  await assert.rejects(client.getJson("/anime/8381/staff"), /Kitsu HTTP 503/);
  assert.equal(attempts, 3);
  assert.equal(client.getStats().unrecoveredFailures, 1);
});
