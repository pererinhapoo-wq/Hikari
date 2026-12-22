import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import yaml from "js-yaml";

const WORKFLOW_PATH = join(
  process.cwd(),
  ".github",
  "workflows",
  "verify-hikari-admin-readonly.yml",
);

function loadWorkflow() {
  const raw = readFileSync(WORKFLOW_PATH, "utf8");
  const parsed = yaml.load(raw);
  return { raw, parsed };
}

function extractWorkflowNodeScript() {
  const { parsed } = loadWorkflow();
  const verifyJob = parsed.jobs["verify-readonly"];
  const scriptStep = verifyJob.steps.find((s) =>
    /Executar verificação read-only/i.test(s.name),
  );
  assert.ok(scriptStep, "Step de execução read-only deve existir");
  const match = scriptStep.run.match(
    /node --input-type=module - <<'EOF'[^\n]*\n([\s\S]*?)\nEOF\b/,
  );
  assert.ok(match, "Bloco Node inline deve ser extraível do workflow");
  return match[1];
}

function runWorkflowNodeWithMockPg({ env = {}, scenario }) {
  const nodeScript = extractWorkflowNodeScript();
  const dir = mkdtempSync(join(tmpdir(), "hikari-verify-ro-"));
  const tracePath = join(dir, "trace.json");
  const mockPgPath = join(dir, "mock-pg.mjs");
  const registerPath = join(dir, "register-mock-pg.mjs");
  const loaderPath = join(dir, "mock-pg-loader.mjs");

  const mockPgCode = `
import { appendFileSync } from "node:fs";
const tracePath = ${JSON.stringify(tracePath)};
const scenario = JSON.parse(process.env.MOCK_SCENARIO || "{}");
function trace(event) {
  appendFileSync(tracePath, JSON.stringify(event) + "\\n");
}
class MockPool {
  constructor(opts) {
    trace({ type: "pool.new", connectionTimeoutMillis: opts.connectionTimeoutMillis, max: opts.max });
  }
  async connect() {
    trace({ type: "pool.connect" });
    if (scenario.connectError) {
      throw new Error(scenario.connectError);
    }
    return {
      async query(sql) {
        trace({ type: "query", sql });
        if (scenario.queryError && sql.includes(scenario.queryErrorAt || "COUNT")) {
          throw new Error(scenario.queryError);
        }
        if (sql.includes("information_schema.tables")) {
          const tables = scenario.tables ?? [
            "catalog_anime",
            "catalog_season",
            "catalog_episode",
            "episode_sources",
            "catalog_anime_id_alias",
            "anime_alias",
          ];
          return { rows: tables.map((table_name) => ({ table_name })) };
        }
        for (const t of [
          "catalog_anime",
          "catalog_season",
          "catalog_episode",
          "episode_sources",
          "catalog_anime_id_alias",
          "anime_alias",
        ]) {
          if (sql.includes('FROM public."' + t + '"') && !sql.includes("NOT EXISTS")) {
            const counts = scenario.counts ?? {
              catalog_anime: 391,
              catalog_season: 180,
              catalog_episode: 61,
              episode_sources: 0,
              catalog_anime_id_alias: 14,
              anime_alias: 0,
            };
            return { rows: [{ total: counts[t] ?? 0 }] };
          }
        }
        if (sql.includes('FROM public."catalog_season" s WHERE NOT EXISTS')) {
          return { rows: [{ total: scenario.orphans?.catalog_season ?? 0 }] };
        }
        if (sql.includes('FROM public."catalog_episode" e WHERE NOT EXISTS (SELECT 1 FROM public."catalog_anime"')) {
          return { rows: [{ total: scenario.orphans?.catalog_episode ?? 0 }] };
        }
        if (sql.includes('FROM public."episode_sources" es WHERE NOT EXISTS')) {
          return { rows: [{ total: scenario.orphans?.episode_sources ?? 0 }] };
        }
        if (sql.includes('FROM public."anime_alias" aa WHERE NOT EXISTS')) {
          return { rows: [{ total: scenario.orphans?.anime_alias ?? 0 }] };
        }
        if (sql.includes('FROM public."catalog_episode" e WHERE NOT EXISTS (SELECT 1 FROM public."catalog_season"')) {
          return { rows: [{ total: scenario.episodesWithoutSeason ?? 0 }] };
        }
        return { rows: [] };
      },
      release() {
        trace({ type: "client.release" });
      },
    };
  }
  async end() {
    trace({ type: "pool.end" });
  }
}
export default { Pool: MockPool };
`;

  const loaderCode = `
import { pathToFileURL } from "node:url";
const mockPgUrl = pathToFileURL(${JSON.stringify(mockPgPath)}).href;
export async function resolve(specifier, context, nextResolve) {
  if (specifier === "pg") {
    return { shortCircuit: true, url: mockPgUrl };
  }
  return nextResolve(specifier, context);
}
`;

  const registerCode = `
import { register } from "node:module";
import { pathToFileURL } from "node:url";
register(pathToFileURL(${JSON.stringify(loaderPath)}).href);
`;

  writeFileSync(mockPgPath, mockPgCode, "utf8");
  writeFileSync(loaderPath, loaderCode, "utf8");
  writeFileSync(registerPath, registerCode, "utf8");
  writeFileSync(tracePath, "", "utf8");

  try {
    const res = spawnSync(
      process.execPath,
      ["--import", registerPath, "--input-type=module", "-"],
      {
        input: nodeScript,
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          ...env,
          MOCK_SCENARIO: JSON.stringify(scenario),
        },
        encoding: "utf8",
      },
    );

    const traceLines = readFileSync(tracePath, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));

    const report = res.stdout.trim() ? JSON.parse(res.stdout) : null;
    return { status: res.status, report, stderr: res.stderr, trace: traceLines };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("workflow tem YAML válido, nome exato, disparo exclusivamente manual, permissions read-only e concorrência protegida", () => {
  const { raw, parsed } = loadWorkflow();
  assert.equal(parsed.name, "HIKARI ADMIN — Verificação de Dados (Read-Only)");
  assert.deepEqual(Object.keys(parsed.on), ["workflow_dispatch"]);
  assert.equal(parsed.on.push, undefined);
  assert.equal(parsed.on.pull_request, undefined);
  assert.equal(parsed.on.schedule, undefined);
  assert.deepEqual(parsed.permissions, { contents: "read" });
  assert.equal(typeof parsed.concurrency?.group, "string");
  assert.equal(parsed.concurrency?.["cancel-in-progress"], false);
  assert.equal(parsed.jobs["verify-readonly"].env?.HIKARI_ADMIN_DB_ENABLED, "false");
  assert.doesNotMatch(raw, /\bDATABASE_URL\b/);
  assert.doesNotMatch(raw, /HIKARI_ADMIN_DB_ENABLED:\s*['"]?true['"]?/i);
  assert.doesNotMatch(raw, /TURSO_CATALOG_SYNC_ENABLED/i);
});

test("secret ausente não interrompe antes do Node.js e gera relatório INCOMPLETE com exit code 1", () => {
  const { parsed } = loadWorkflow();
  const verifyJob = parsed.jobs["verify-readonly"];
  const stepNames = verifyJob.steps.map((s) => s.name);
  const execIndex = verifyJob.steps.findIndex((s) =>
    /Executar verificação read-only/i.test(s.name),
  );
  const uploadIndex = verifyJob.steps.findIndex((s) =>
    /Salvar relatório como artefato/i.test(s.name),
  );

  assert.ok(execIndex >= 0, "Step de execução read-only deve existir");
  assert.ok(uploadIndex > execIndex, "Upload deve ocorrer após o step de execução");
  assert.equal(
    verifyJob.steps.some((s) => /Validar presença do Secret/i.test(s.name)),
    false,
    "Não deve existir step separado bloqueando antes do Node.js",
  );

  const stepsBeforeExec = verifyJob.steps.slice(0, execIndex);
  for (const step of stepsBeforeExec) {
    assert.doesNotMatch(
      step.run ?? "",
      /HIKARI_ADMIN_DATABASE_URL/,
      `Step "${step.name}" (${stepNames.indexOf(step.name)}) não deve validar ou interromper por HIKARI_ADMIN_DATABASE_URL antes do Node.js`,
    );
  }

  const nodeMissing = runWorkflowNodeWithMockPg({
    env: { HIKARI_ADMIN_DATABASE_URL: "" },
    scenario: {},
  });
  assert.equal(nodeMissing.status, 1);
  assert.equal(nodeMissing.report.status, "INCOMPLETE");
  assert.equal(nodeMissing.report.error, "HIKARI_ADMIN_DATABASE_URL não está definida.");
  assert.equal(nodeMissing.trace.length, 0);

  const nodeBlank = runWorkflowNodeWithMockPg({
    env: { HIKARI_ADMIN_DATABASE_URL: "   " },
    scenario: {},
  });
  assert.equal(nodeBlank.status, 1);
  assert.equal(nodeBlank.report.status, "INCOMPLETE");
  assert.equal(nodeBlank.report.error, "HIKARI_ADMIN_DATABASE_URL não está definida.");
  assert.equal(nodeBlank.trace.length, 0);

  const uploadStep = verifyJob.steps[uploadIndex];
  assert.equal(uploadStep.if, "always()");
});

test("contagens exatamente esperadas retornam VERIFIED, exit code 0, zero diferenças e ROLLBACK/release/end", () => {
  const res = runWorkflowNodeWithMockPg({
    env: { HIKARI_ADMIN_DATABASE_URL: "postgresql://user:SECRET@ep-admin.neon.tech/admin" },
    scenario: {},
  });

  assert.equal(res.status, 0);
  assert.equal(res.report.mode, "read-only");
  assert.equal(res.report.targetName, "HIKARI ADMIN");
  assert.equal(res.report.status, "VERIFIED");
  assert.deepEqual(res.report.differences, {});
  assert.equal(res.report.counts.catalog_anime.actual, 391);
  assert.equal(res.report.counts.catalog_anime.status, "OK");
  assert.equal(res.report.counts.catalog_season.actual, 180);
  assert.equal(res.report.counts.catalog_episode.actual, 61);
  assert.equal(res.report.counts.episode_sources.actual, 0);
  assert.equal(res.report.counts.catalog_anime_id_alias.actual, 14);
  assert.equal(res.report.counts.anime_alias.actual, 0);
  assert.equal(res.report.additionalChecks.orphans.catalog_anime_id_alias, "unavailable_no_strict_fk");

  const queries = res.trace.filter((e) => e.type === "query").map((e) => e.sql);
  assert.equal(queries[0], "BEGIN READ ONLY");
  assert.equal(queries.at(-1), "ROLLBACK");
  assert.ok(res.trace.some((e) => e.type === "client.release"));
  assert.ok(res.trace.some((e) => e.type === "pool.end"));
});

test("contagens divergentes retornam DIVERGENT, exit code 2, differences preenchido e ROLLBACK/release/end", () => {
  const res = runWorkflowNodeWithMockPg({
    env: { HIKARI_ADMIN_DATABASE_URL: "postgresql://user:SECRET@ep-admin.neon.tech/admin" },
    scenario: {
      counts: {
        catalog_anime: 390,
        catalog_season: 180,
        catalog_episode: 65,
        episode_sources: 0,
        catalog_anime_id_alias: 14,
        anime_alias: 0,
      },
    },
  });

  assert.equal(res.status, 2);
  assert.equal(res.report.status, "DIVERGENT");
  assert.deepEqual(res.report.differences, {
    catalog_anime: { expected: 391, actual: 390, diff: -1 },
    catalog_episode: { expected: 61, actual: 65, diff: 4 },
  });
  assert.equal(res.report.counts.catalog_anime.status, "DIVERGENT");
  assert.equal(res.report.counts.catalog_season.status, "OK");

  const queries = res.trace.filter((e) => e.type === "query").map((e) => e.sql);
  assert.equal(queries[0], "BEGIN READ ONLY");
  assert.equal(queries.at(-1), "ROLLBACK");
  assert.ok(res.trace.some((e) => e.type === "client.release"));
  assert.ok(res.trace.some((e) => e.type === "pool.end"));
});

test("verificações de órfãos ou episódios sem temporada válida retornam DIVERGENT e exit code 2", () => {
  const res = runWorkflowNodeWithMockPg({
    env: { HIKARI_ADMIN_DATABASE_URL: "postgresql://user:SECRET@ep-admin.neon.tech/admin" },
    scenario: {
      orphans: { catalog_episode: 2 },
      episodesWithoutSeason: 3,
    },
  });

  assert.equal(res.status, 2);
  assert.equal(res.report.status, "DIVERGENT");
  assert.deepEqual(res.report.differences, {});
  assert.equal(res.report.additionalChecks.orphans.catalog_episode, 2);
  assert.equal(res.report.additionalChecks.episodesWithoutSeason, 3);
  assert.equal(
    res.trace.filter((e) => e.type === "query").at(-1).sql,
    "ROLLBACK",
  );
  assert.ok(res.trace.some((e) => e.type === "client.release"));
  assert.ok(res.trace.some((e) => e.type === "pool.end"));
});

test("tabela inexistente retorna INCOMPLETE, exit code 1 e executa ROLLBACK + release + pool.end", () => {
  const res = runWorkflowNodeWithMockPg({
    env: { HIKARI_ADMIN_DATABASE_URL: "postgresql://user:SECRET@ep-admin.neon.tech/admin" },
    scenario: {
      tables: ["catalog_anime", "catalog_season"],
    },
  });

  assert.equal(res.status, 1);
  assert.equal(res.report.status, "INCOMPLETE");
  assert.equal(res.report.additionalChecks.tablesExist.catalog_anime, true);
  assert.equal(res.report.additionalChecks.tablesExist.catalog_episode, false);

  const queries = res.trace.filter((e) => e.type === "query").map((e) => e.sql);
  assert.deepEqual(queries, [
    "BEGIN READ ONLY",
    "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'",
    "ROLLBACK",
  ]);
  assert.ok(res.trace.some((e) => e.type === "client.release"));
  assert.ok(res.trace.some((e) => e.type === "pool.end"));
});

test("falha de conexão e falha durante consulta retornam INCOMPLETE, sanitizam URL/credenciais e liberam recursos", () => {
  const secretUrl = "postgresql://admin_user:SUPER_SECRET_PASS@ep-admin.neon.tech/hikari_admin";

  const connFail = runWorkflowNodeWithMockPg({
    env: { HIKARI_ADMIN_DATABASE_URL: secretUrl },
    scenario: {
      connectError: `connect failed for ${secretUrl}`,
    },
  });
  assert.equal(connFail.status, 1);
  assert.equal(connFail.report.status, "INCOMPLETE");
  assert.doesNotMatch(connFail.report.error, /SUPER_SECRET_PASS|ep-admin\.neon\.tech/);
  assert.doesNotMatch(connFail.stderr, /SUPER_SECRET_PASS|ep-admin\.neon\.tech/);
  assert.ok(connFail.trace.some((e) => e.type === "pool.end"));
  assert.equal(connFail.trace.some((e) => e.type === "query" && e.sql === "ROLLBACK"), false);

  const queryFail = runWorkflowNodeWithMockPg({
    env: { HIKARI_ADMIN_DATABASE_URL: secretUrl },
    scenario: {
      queryError: `query failed on ${secretUrl} password=MY_PASS`,
      queryErrorAt: "catalog_season",
    },
  });
  assert.equal(queryFail.status, 1);
  assert.equal(queryFail.report.status, "INCOMPLETE");
  assert.doesNotMatch(queryFail.report.error, /SUPER_SECRET_PASS|MY_PASS/);
  assert.equal(queryFail.trace.filter((e) => e.type === "query").at(-1).sql, "ROLLBACK");
  assert.ok(queryFail.trace.some((e) => e.type === "client.release"));
  assert.ok(queryFail.trace.some((e) => e.type === "pool.end"));
});

test("upload do relatório executa mesmo em falhas (if: always()) sem mascarar falha original", () => {
  const { parsed } = loadWorkflow();
  const verifyJob = parsed.jobs["verify-readonly"];
  const scriptStep = verifyJob.steps.find((s) =>
    /Executar verificação read-only/i.test(s.name),
  );
  assert.match(scriptStep.run, /exit "\$exit_code"/);

  const uploadStep = verifyJob.steps.find((s) =>
    /Salvar relatório como artefato/i.test(s.name),
  );
  assert.ok(uploadStep);
  assert.equal(uploadStep.if, "always()");
  assert.equal(uploadStep.uses, "actions/upload-artifact@v4");
  assert.equal(uploadStep.with.name, "hikari-admin-readonly-report");
  assert.equal(uploadStep.with["retention-days"], 7);
});

test("garantia estática e em execução de que nenhuma operação de escrita é executada", () => {
  const scriptContent = extractWorkflowNodeScript();
  assert.match(scriptContent, /BEGIN READ ONLY/);
  assert.match(scriptContent, /ROLLBACK/);
  assert.doesNotMatch(
    scriptContent,
    /\b(INSERT|UPDATE|DELETE|TRUNCATE|CREATE|ALTER|DROP|COMMIT)\b/i,
  );

  const res = runWorkflowNodeWithMockPg({
    env: { HIKARI_ADMIN_DATABASE_URL: "postgresql://user:SECRET@ep-admin.neon.tech/admin" },
    scenario: {},
  });
  const queries = res.trace.filter((e) => e.type === "query").map((e) => e.sql);
  for (const sql of queries) {
    assert.ok(
      sql === "BEGIN READ ONLY" || sql === "ROLLBACK" || /^SELECT\b/i.test(sql),
      `SQL inesperado detectado: ${sql}`,
    );
  }
});
