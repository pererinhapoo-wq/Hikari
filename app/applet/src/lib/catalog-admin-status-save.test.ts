import test from "node:test";
import assert from "node:assert";
import { animeAdminPostSchema } from "@/lib/catalog-admin-ops.server";

test("Hikari Admin Anime Status Validation and Save Suite", async (t) => {
  await t.test("1. Aceita status canônicos válidos (FINISHED, RELEASING, etc.)", () => {
    const validStatuses = ["FINISHED", "RELEASING", "NOT_YET_RELEASED", "CANCELLED", "HIATUS"];
    for (const status of validStatuses) {
      const parsed = animeAdminPostSchema.safeParse({
        id: "test-anime-1",
        title: "Test Anime",
        status,
      });
      assert.strictEqual(parsed.success, true);
      if (parsed.success) {
        assert.strictEqual(parsed.data.status, status);
      }
    }
  });

  await t.test("2. Rejeita status inválidos (ex: rótulos em português ou strings arbitrárias)", () => {
    const invalidStatuses = ["Encerrado", "Em exibição", "INVALID", "COMPLETED", "WATCHING"];
    for (const status of invalidStatuses) {
      const parsed = animeAdminPostSchema.safeParse({
        id: "test-anime-2",
        title: "Test Anime 2",
        status,
      });
      assert.strictEqual(parsed.success, false);
    }
  });

  await t.test("3. Converte string vazia ou nula para null (preservando omitidos)", () => {
    const parsedEmpty = animeAdminPostSchema.safeParse({
      id: "test-anime-3",
      title: "Test Anime 3",
      status: "",
    });
    assert.strictEqual(parsedEmpty.success, true);
    if (parsedEmpty.success) {
      assert.strictEqual(parsedEmpty.data.status, null);
    }

    const parsedOmitted = animeAdminPostSchema.safeParse({
      id: "test-anime-4",
      title: "Test Anime 4",
    });
    assert.strictEqual(parsedOmitted.success, true);
    if (parsedOmitted.success) {
      assert.strictEqual(parsedOmitted.data.status, undefined);
    }
  });

  await t.test("4. Outros campos explicitamente enviados continuam atualizáveis junto com o status", () => {
    const parsed = animeAdminPostSchema.safeParse({
      id: "test-anime-5",
      title: "Updated Title",
      status: "FINISHED",
      year: 2024,
      format: "MOVIE",
    });
    assert.strictEqual(parsed.success, true);
    if (parsed.success) {
      assert.strictEqual(parsed.data.status, "FINISHED");
      assert.strictEqual(parsed.data.title, "Updated Title");
      assert.strictEqual(parsed.data.year, 2024);
      assert.strictEqual(parsed.data.format, "MOVIE");
    }
  });
});
