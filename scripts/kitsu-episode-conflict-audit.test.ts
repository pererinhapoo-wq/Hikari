import assert from "node:assert/strict";
import test from "node:test";
import { auditEpisodeConflicts } from "./kitsu-episode-conflict-audit";
import type { KitsuResource } from "../src/lib/kitsu-import/types";

function ep(id: string, number: number, relativeNumber: number | null, title: string, airdate: string | null): KitsuResource {
  return {
    id,
    type: "episodes",
    attributes: { number, relativeNumber, seasonNumber: 1, canonicalTitle: title, airdate },
  };
}

test("audita todas as colisões de um anime sem parar na primeira", () => {
  const findings = auditEpisodeConflicts("8351", [
    ep("198390", 6, null, "Gohan the Teacher! Videl's Flying Technique Tutorial", null),
    ep("198391", 6, null, "A Troubling Premonition! The Appearance of a Mysterious Warrior!!", "2014-05-11"),
    ep("198392", 8, null, "Episode 8A", null),
    ep("198393", 8, null, "Episode 8B", "2014-05-18"),
  ]);
  assert.equal(findings.length, 2);
  assert.deepEqual(findings.map((item) => item.classification), ["requires-review", "requires-review"]);
  assert.deepEqual(findings.map((item) => item.episodes.map((candidate) => candidate.id)), [
    ["198390", "198391"],
    ["198392", "198393"],
  ]);
});

test("classifica relativeNumber como resolvível sem alterar os recursos", () => {
  const findings = auditEpisodeConflicts("59", [
    ep("1909", 39, 38, "The Newtype: Challia Bull", "1979-12-22"),
    ep("1910", 39, 39, "The Newtype: Challia Bull", "1979-12-29"),
  ]);
  assert.equal(findings.length, 1);
  assert.equal(findings[0]!.classification, "relative-number-resolvable");
  assert.deepEqual(findings[0]!.suggestedNumbers, [
    { id: "1909", number: 38 },
    { id: "1910", number: 39 },
  ]);
});

test("não sugere resolução quando relativeNumber colide com outro número primário", () => {
  const findings = auditEpisodeConflicts("1", [
    ep("a", 39, 38, "A", null),
    ep("b", 39, 39, "B", null),
    ep("c", 38, 38, "C", null),
  ]);
  assert.equal(findings.length, 1);
  assert.equal(findings[0]!.classification, "requires-review");
  assert.equal(findings[0]!.suggestedNumbers, null);
});

test("deduplica cópias idênticas e registra IDs repetidos com conteúdo divergente", () => {
  const duplicate = ep("same", 1, 1, "Same", null);
  const findings = auditEpisodeConflicts("1", [
    duplicate,
    structuredClone(duplicate),
    ep("same", 2, 2, "Changed", null),
  ]);
  assert.equal(findings.length, 1);
  assert.equal(findings[0]!.kind, "duplicate-id-conflict");
});
