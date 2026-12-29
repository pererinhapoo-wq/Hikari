import { readdirSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

function args(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const value of argv) {
    if (!value.startsWith("--")) continue;
    const i = value.indexOf("=");
    if (i > 2) out[value.slice(2, i)] = value.slice(i + 1);
  }
  return out;
}

function findFile(root: string, name: string): string {
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name === name) found.push(path);
    }
  };
  walk(root);
  if (found.length !== 1) throw new Error(`Esperado exatamente um ${name}; encontrados: ${found.length}`);
  return found[0];
}

function readJsonl(path: string): unknown[] {
  return readFileSync(path, "utf8").split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line) as unknown);
}

function size(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function max(values: number[]): number {
  let maximum = 0;
  for (const value of values) {
    if (value > maximum) maximum = value;
  }
  return maximum;
}

function main() {
  const input = args(process.argv.slice(2));
  const catalogDir = resolve(input.catalog ?? "");
  const entitiesDir = resolve(input.entities ?? "");
  const episodesDir = resolve(input.episodes ?? "");
  const output = resolve(input.output ?? "");
  if (!input.catalog || !input.entities || !input.episodes || !input.output) {
    throw new Error("Uso: --catalog=<dir> --entities=<dir> --episodes=<dir> --output=<json>");
  }

  const catalog = readJsonl(findFile(catalogDir, "catalog-anime.jsonl"));
  const animeSizes = catalog.map((row) => {
    const value = row as { anime?: unknown };
    if (!value.anime) throw new Error("Registro de catálogo sem objeto anime.");
    return size(value.anime);
  });
  const aliasSizes = catalog.flatMap((row) => {
    const value = row as { aliases?: unknown[] };
    return (value.aliases ?? []).map(size);
  });
  const idAliasSizes = catalog.flatMap((row) => {
    const value = row as { idAliases?: unknown[] };
    return (value.idAliases ?? []).map(size);
  });

  const entityFiles: Record<string, string> = {
    catalog_character: "characters.jsonl",
    catalog_person: "people.jsonl",
    catalog_studio: "studios.jsonl",
    catalog_company: "companies.jsonl",
    anime_character: "anime-characters.jsonl",
    character_voice_actor: "character-voice-actors.jsonl",
    anime_staff: "anime-staff.jsonl",
    anime_studio: "anime-studios.jsonl",
    anime_company: "anime-companies.jsonl",
  };
  const estimates: Record<string, number> = {
    catalog_anime: max(animeSizes),
    anime_alias: max(aliasSizes),
    catalog_anime_id_alias: max(idAliasSizes),
  };
  for (const [table, file] of Object.entries(entityFiles)) {
    estimates[table] = max(readJsonl(findFile(entitiesDir, file)).map(size));
  }

  const seasons = readJsonl(findFile(episodesDir, "seasons.jsonl"));
  const episodes = readJsonl(findFile(episodesDir, "episodes.jsonl"));
  estimates.catalog_season = max(seasons.map(size));
  estimates.catalog_episode = max(episodes.map(size));

  // Public projections add derived fields; reserve 1 KiB beyond the source row size.
  estimates.public_anime_projection = estimates.catalog_anime + 1024;
  estimates.public_anime_alias_projection = estimates.catalog_anime_id_alias + 1024;
  estimates.public_episode_projection = estimates.catalog_episode + 1024;
  estimates.episode_sources = 0;

  const expectedTables = [
    "catalog_anime", "anime_alias", "catalog_anime_id_alias",
    "catalog_character", "catalog_studio", "catalog_company", "catalog_person",
    "anime_character", "character_voice_actor", "anime_studio", "anime_company", "anime_staff",
    "episode_sources", "catalog_season", "catalog_episode",
    "public_anime_projection", "public_anime_alias_projection", "public_episode_projection",
  ];
  const missing = expectedTables.filter((table) => !Number.isSafeInteger(estimates[table]) || estimates[table] < 0);
  if (missing.length) throw new Error(`Estimativas de payload ausentes: ${missing.join(", ")}`);

  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, `${JSON.stringify({
    version: 1,
    source: "maximum serialized JSONL record size per normalized table; projections include 1 KiB derived-field reserve",
    maxSerializedRowBytesByTable: estimates,
  }, null, 2)}\n`, "utf8");
  process.stdout.write(`${JSON.stringify({
    ok: true,
    tables: expectedTables.length,
    largestSourceRowBytes: Math.max(...Object.values(estimates)),
    output,
    maxSerializedRowBytesByTable: estimates,
  }, null, 2)}\n`);
}

main();
