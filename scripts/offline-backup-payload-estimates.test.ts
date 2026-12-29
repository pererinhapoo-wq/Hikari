import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const root = process.cwd();
const cli = (script: string, argv: string[]) =>
  execFileSync(process.execPath, ["--import", "tsx", join(root, "scripts", script), ...argv], {
    cwd: root,
    encoding: "utf8",
  });
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const writeJson = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value, null, 2));
const writeJsonl = (path: string, values: unknown[]) =>
  writeFileSync(path, values.map((value) => JSON.stringify(value)).join("\n") + "\n");

test("payload estimator maps maximum serialized source rows to all normalized tables", () => {
  const dir = mkdtempSync(join(tmpdir(), "hikari-payload-estimate-test-"));
  const catalog = join(dir, "catalog");
  const entities = join(dir, "entities");
  const episodes = join(dir, "episodes");
  mkdirSync(catalog);
  mkdirSync(entities);
  mkdirSync(episodes);
  writeJsonl(join(catalog, "catalog-anime.jsonl"), [{
    anime: { id: "a", title: "A" },
    aliases: [{ anime_id: "a", alias: "Alias", alias_norm: "alias" }],
    idAliases: [{ old_id: "old", current_id: "a" }],
  }]);
  const entityNames = [
    "characters", "people", "studios", "companies", "anime-characters",
    "character-voice-actors", "anime-staff", "anime-studios", "anime-companies",
  ];
  for (const name of entityNames) writeJsonl(join(entities, `${name}.jsonl`), [{ id: name, label: "x".repeat(20) }]);
  writeJsonl(join(episodes, "seasons.jsonl"), [{ animeId: "a", number: 1 }]);
  writeJsonl(join(episodes, "episodes.jsonl"), [{ id: "ep", animeId: "a", synopsis: "x".repeat(40) }]);

  const output = join(dir, "payload.json");
  cli("estimate-kitsu-offline-payloads.ts", [
    `--catalog=${catalog}`, `--entities=${entities}`, `--episodes=${episodes}`, `--output=${output}`,
  ]);
  const result = JSON.parse(readFileSync(output, "utf8"));
  assert.equal(Object.keys(result.maxSerializedRowBytesByTable).length, 18);
  assert.equal(result.maxSerializedRowBytesByTable.catalog_anime, Buffer.byteLength(JSON.stringify({ id: "a", title: "A" })));
  assert.ok(result.maxSerializedRowBytesByTable.public_episode_projection > result.maxSerializedRowBytesByTable.catalog_episode);
});


test("payload estimator handles entity files larger than the JavaScript argument limit", () => {
  const dir = mkdtempSync(join(tmpdir(), "hikari-payload-estimate-large-test-"));
  const catalog = join(dir, "catalog");
  const entities = join(dir, "entities");
  const episodes = join(dir, "episodes");
  mkdirSync(catalog);
  mkdirSync(entities);
  mkdirSync(episodes);
  writeJsonl(join(catalog, "catalog-anime.jsonl"), [{
    anime: { id: "a", title: "A" },
    aliases: [],
    idAliases: [],
  }]);
  const entityNames = [
    "characters", "people", "studios", "companies", "anime-characters",
    "character-voice-actors", "anime-staff", "anime-studios", "anime-companies",
  ];
  for (const name of entityNames) {
    const path = join(entities, `${name}.jsonl`);
    if (name === "characters") {
      const rows = Array.from({ length: 150_000 }, (_, id) => JSON.stringify({ id, label: "x" }));
      writeFileSync(path, rows.join("\n") + "\n");
    } else {
      writeJsonl(path, [{ id: name, label: "x" }]);
    }
  }
  writeJsonl(join(episodes, "seasons.jsonl"), [{ animeId: "a", number: 1 }]);
  writeJsonl(join(episodes, "episodes.jsonl"), [{ id: "ep", animeId: "a" }]);

  const output = join(dir, "payload.json");
  cli("estimate-kitsu-offline-payloads.ts", [
    `--catalog=${catalog}`, `--entities=${entities}`, `--episodes=${episodes}`, `--output=${output}`,
  ]);
  const result = JSON.parse(readFileSync(output, "utf8"));
  assert.equal(result.maxSerializedRowBytesByTable.catalog_character, Buffer.byteLength(JSON.stringify({ id: 149_999, label: "x" })));
});
