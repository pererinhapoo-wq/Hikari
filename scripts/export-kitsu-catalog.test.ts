import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { exportKitsuCatalog, type KitsuAnimePage, type KitsuExportClient } from "./export-kitsu-catalog";

function anime(id: string, title = `Anime ${id}`) {
  return {
    id,
    type: "anime",
    attributes: { canonicalTitle: title, titles: { en_jp: title }, subtype: "TV", status: "finished" },
    relationships: {},
  } as const;
}

function fakeClient(pages: KitsuAnimePage[]): KitsuExportClient {
  let index = 0;
  return {
    async fetchAnimePage() {
      const page = pages[index++];
      if (!page) throw new Error("Página inesperada");
      return page;
    },
    getStats: () => ({ pagesFetched: index, recoveredFailures: 0, unrecoveredFailures: 0 }),
  };
}

function page(items: ReturnType<typeof anime>[], nextUrl: string | null, totalCount: number): KitsuAnimePage {
  return { items: items as unknown as KitsuAnimePage["items"], included: [], nextUrl, totalCount, incompleteResponse: false };
}

test("exporta registros mapeados, manifesto e checksum após paginação completa", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kitsu-export-"));
  try {
    const manifest = await exportKitsuCatalog({
      client: fakeClient([page([anime("1"), anime("2")], "/page/2", 3), page([anime("3")], null, 3)]),
      outputDir: dir,
      now: () => new Date("2026-01-01T00:00:00.000Z"),
    });
    const lines = (await readFile(join(dir, "catalog-anime.jsonl"), "utf8")).trim().split("\n");
    assert.equal(manifest.animeRecords, 3);
    assert.equal(manifest.pagesFetched, 2);
    assert.equal(manifest.paginationComplete, true);
    assert.equal(lines.length, 3);
    assert.equal(JSON.parse(lines[0]).anime.id, "kitsu-1");
    assert.equal((await readFile(join(dir, "manifest.json"), "utf8")).includes(manifest.sha256), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("deduplica repetição idêntica e registra contador", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kitsu-export-"));
  try {
    const manifest = await exportKitsuCatalog({
      client: fakeClient([page([anime("1"), anime("1")], null, 1)]),
      outputDir: dir,
    });
    assert.equal(manifest.animeRecords, 1);
    assert.equal(manifest.duplicateRecords, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("bloqueia duplicata conflitante e não publica arquivos finais", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kitsu-export-"));
  try {
    await assert.rejects(
      exportKitsuCatalog({ client: fakeClient([page([anime("1", "A"), anime("1", "B")], null, 1)]), outputDir: dir }),
      /duplicado conflitante/,
    );
    await assert.rejects(readFile(join(dir, "manifest.json")));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("bloqueia divergência de meta.count", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kitsu-export-"));
  try {
    await assert.rejects(
      exportKitsuCatalog({ client: fakeClient([page([anime("1")], null, 2)]), outputDir: dir }),
      /Coleta incompleta/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("bloqueia ciclo de paginação", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kitsu-export-"));
  try {
    await assert.rejects(
      exportKitsuCatalog({ client: fakeClient([page([anime("1")], "/loop", 2), page([anime("2")], "/loop", 2)]), outputDir: dir }),
      /Ciclo detectado/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("bloqueia resposta incompleta e limite de páginas", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kitsu-export-"));
  try {
    await assert.rejects(
      exportKitsuCatalog({ client: fakeClient([{ ...page([anime("1")], null, 1), incompleteResponse: true }]), outputDir: dir }),
      /Resposta incompleta/,
    );
    await assert.rejects(
      exportKitsuCatalog({ client: fakeClient([page([anime("1")], "/next", 2)]), outputDir: dir, maxPages: 1 }),
      /Limite de páginas/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
