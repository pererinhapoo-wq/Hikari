import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import yaml from "js-yaml";

const WORKFLOW_PATH = join(
  process.cwd(),
  ".github",
  "workflows",
  "rebuild-admin-turso-apply.yml",
);

const REQUIRED_SECRETS = [
  "TURSO_CATALOG_DATABASE_URL",
  "TURSO_CATALOG_AUTH_TOKEN",
  "HIKARI_ADMIN_DATABASE_URL",
  "HIKARI_EPISODE_DATABASE_URL",
];

const ISOLATION_GUARD_VARS = [
  "DATABASE_URL",
  "DATABASE_URL_CORE_2",
  "HIKARI_EPISODE_DATABASE_URL",
  "DATABASE_URL_PROFILE",
  "DATABASE_URL_SOCIAL",
  "DATABASE_URL_COMMENTS",
];

function loadWorkflow() {
  const raw = readFileSync(WORKFLOW_PATH, "utf8");
  const parsed = yaml.load(raw);
  return { raw, parsed };
}

test("workflow tem YAML válido, nome exato, disparo exclusivamente manual, permissions read-only e concorrência protegida", () => {
  const { parsed } = loadWorkflow();
  assert.equal(parsed.name, "HIKARI ADMIN - Aplicar Reconstrução Turso");
  assert.deepEqual(Object.keys(parsed.on), ["workflow_dispatch"]);
  assert.equal(parsed.on.push, undefined);
  assert.equal(parsed.on.pull_request, undefined);
  assert.equal(parsed.on.schedule, undefined);
  assert.deepEqual(parsed.permissions, { contents: "read" });
  assert.equal(typeof parsed.concurrency?.group, "string");
  assert.equal(parsed.concurrency?.["cancel-in-progress"], false);
});

test("inputs obrigatórios exigem confirm_apply booleano padrão false e confirm_target texto", () => {
  const { parsed } = loadWorkflow();
  const inputs = parsed.on.workflow_dispatch.inputs;
  assert.equal(inputs.confirm_apply.type, "boolean");
  assert.equal(inputs.confirm_apply.required, true);
  assert.equal(inputs.confirm_apply.default, false);
  assert.equal(inputs.confirm_target.type, "string");
  assert.equal(inputs.confirm_target.required, true);
  assert.equal(inputs.confirm_target.default, "");
});

test("bloqueio real de confirmação quando confirm_apply=false ou confirm_target incorreto", () => {
  const { parsed } = loadWorkflow();
  const validateJob = parsed.jobs["validate-confirmation"];
  const confirmStep = validateJob.steps[0];
  assert.ok(confirmStep?.run, "Step de validação de confirmação deve existir");

  const runCheck = (confirmApply, confirmTarget) =>
    spawnSync("bash", ["-c", confirmStep.run], {
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        CONFIRM_APPLY: confirmApply,
        CONFIRM_TARGET: confirmTarget,
      },
      encoding: "utf8",
    });

  assert.notEqual(runCheck("false", "HIKARI_ADMIN_DATABASE_URL").status, 0);
  assert.notEqual(runCheck("", "HIKARI_ADMIN_DATABASE_URL").status, 0);
  assert.notEqual(runCheck("true", "").status, 0);
  assert.notEqual(runCheck("true", "DATABASE_URL").status, 0);
  assert.notEqual(runCheck("true", "hikari_admin_database_url").status, 0);
  assert.equal(runCheck("true", "HIKARI_ADMIN_DATABASE_URL").status, 0);
});

test("job apply-rebuild exige needs + dupla confirmação, não ativa HIKARI_ADMIN_DB_ENABLED e não faz deploy", () => {
  const { raw, parsed } = loadWorkflow();
  const applyJob = parsed.jobs["apply-rebuild"];
  assert.ok(applyJob, "Job apply-rebuild deve existir");
  assert.equal(applyJob.needs, "validate-confirmation");
  assert.match(applyJob.if, /needs\.validate-confirmation\.result == 'success'/);
  assert.match(applyJob.if, /inputs\.confirm_apply == true/);
  assert.match(applyJob.if, /inputs\.confirm_target == 'HIKARI_ADMIN_DATABASE_URL'/);
  assert.equal(applyJob.env?.HIKARI_ADMIN_DB_ENABLED, "false");
  assert.doesNotMatch(raw, /HIKARI_ADMIN_DB_ENABLED:\s*['"]?true['"]?/i);
  assert.doesNotMatch(raw, /\b(wrangler|vercel|deploy|cloudflare)\b/i);
  assert.match(
    raw,
    /node scripts\/rebuild-admin-from-turso\.mjs --apply --confirm-target=HIKARI_ADMIN_DATABASE_URL\b/,
  );
});

test("validação dos 4 secrets obrigatórios falha quando qualquer um está ausente e não expõe valores", () => {
  const { parsed } = loadWorkflow();
  const applyJob = parsed.jobs["apply-rebuild"];
  const secretsStep = applyJob.steps.find((s) =>
    /Validar presença dos Secrets obrigatórios/i.test(s.name),
  );
  assert.ok(secretsStep, "Step de validação de secrets deve existir");

  for (const name of [...REQUIRED_SECRETS, ...ISOLATION_GUARD_VARS]) {
    assert.ok(secretsStep.env[name], `Secret ${name} deve ser mapeado no step de validação`);
  }

  const baseEnv = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    TURSO_CATALOG_DATABASE_URL: "libsql://secret-turso-example.turso.io",
    TURSO_CATALOG_AUTH_TOKEN: "SECRET_TOKEN_SHOULD_NOT_LEAK",
    HIKARI_ADMIN_DATABASE_URL: "postgresql://user:SECRET_PASS@ep-admin.neon.tech/admin",
    HIKARI_EPISODE_DATABASE_URL: "postgresql://user:SECRET_EP@ep-ep.neon.tech/episode",
  };

  for (const missingKey of REQUIRED_SECRETS) {
    const env = { ...baseEnv, [missingKey]: "" };
    const res = spawnSync("bash", ["-c", secretsStep.run], { env, encoding: "utf8" });
    assert.notEqual(res.status, 0, `Deve falhar quando ${missingKey} está ausente`);
    const output = `${res.stdout}\n${res.stderr}`;
    assert.doesNotMatch(output, /SECRET_TOKEN_SHOULD_NOT_LEAK|SECRET_PASS|SECRET_EP/);
  }

  const okRes = spawnSync("bash", ["-c", secretsStep.run], { env: baseEnv, encoding: "utf8" });
  assert.equal(okRes.status, 0);
  const okOutput = `${okRes.stdout}\n${okRes.stderr}`;
  assert.doesNotMatch(okOutput, /SECRET_TOKEN_SHOULD_NOT_LEAK|SECRET_PASS|SECRET_EP/);
});

test("steps de reconstrução recebem todas as variáveis de isolamento e pós-validação é read-only com contagens esperadas", () => {
  const { parsed } = loadWorkflow();
  const applyJob = parsed.jobs["apply-rebuild"];

  const scriptSteps = applyJob.steps.filter((s) =>
    /node scripts\/rebuild-admin-from-turso\.mjs\b/.test(s.run ?? ""),
  );
  assert.equal(scriptSteps.length, 3, "Esperados pré dry-run, apply e pós dry-run");
  for (const step of scriptSteps) {
    for (const secretName of [...REQUIRED_SECRETS, ...ISOLATION_GUARD_VARS]) {
      assert.ok(step.env?.[secretName], `Step "${step.name}" deve mapear ${secretName}`);
    }
  }

  const postStep = applyJob.steps.find((s) => /Validação pós-aplicação/i.test(s.name));
  assert.ok(postStep, "Step de validação pós-aplicação deve existir");
  assert.match(postStep.run, /catalog_anime:\s*391/);
  assert.match(postStep.run, /catalog_season:\s*180/);
  assert.match(postStep.run, /catalog_episode:\s*61/);
  assert.match(postStep.run, /episode_sources:\s*0/);
  assert.match(postStep.run, /catalog_anime_id_alias:\s*14/);
  assert.match(postStep.run, /trg_prevent_catalog_anime_alias_cycle/);
  assert.match(postStep.run, /assert\.deepEqual\(epAfter,\s*epBefore/);
  assert.match(postStep.run, /SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY/);
  assert.doesNotMatch(
    postStep.run,
    /\b(DELETE\s+FROM|TRUNCATE\b|UPDATE\s+["\w]|INSERT\s+INTO|ALTER\s+TABLE|DROP\s+TABLE)\b/i,
  );
  assert.doesNotMatch(postStep.run, /\b(DELETE|TRUNCATE|UPDATE|INSERT)\b/);
});

test("pré-validação obrigatória valida safeToRebuild, episodeStorageComparison, contagens (2 animes, 26 episódios) e zero divergências", () => {
  const { parsed } = loadWorkflow();
  const applyJob = parsed.jobs["apply-rebuild"];
  const preValStep = applyJob.steps.find((s) =>
    /Validar pré-requisito safeToRebuild/i.test(s.name),
  );
  assert.ok(preValStep, "Step de validação prévia de safeToRebuild deve existir");

  const runPreVal = (jsonObj) => {
    const tmpDir = process.env.RUNNER_TEMP ?? "/tmp";
    const res = spawnSync("bash", ["-c", `
      export RUNNER_TEMP="${tmpDir}"
      mkdir -p "$RUNNER_TEMP"
      cat <<'JSON' > "$RUNNER_TEMP/pre-dry-run.json"
${JSON.stringify(jsonObj)}
JSON
      ${preValStep.run}
    `], { encoding: "utf8" });
    return res;
  };

  const validReport = {
    safeToRebuild: true,
    issues: { schemaBlockers: [] },
    episodeStorageComparison: {
      checked: true,
      missingInRebuild: {
        animes: ["anime-1", "anime-2"],
        episodes: Array.from({ length: 26 }, (_, i) => `ep-${i + 1}`),
      },
      divergences: {
        showInRecent: [],
        episodes: [],
      },
    },
  };

  // 1. Cenário válido
  const okRes = runPreVal(validReport);
  assert.equal(okRes.status, 0, "Deve passar com 2 animes, 26 episódios e zero divergências");

  // 2. safeToRebuild=false
  assert.notEqual(runPreVal({ ...validReport, safeToRebuild: false }).status, 0);

  // 3. Schema blockers presente
  assert.notEqual(runPreVal({ ...validReport, issues: { schemaBlockers: ["Erro"] } }).status, 0);

  // 4. episodeStorageComparison ausente ou checked=false
  assert.notEqual(runPreVal({ ...validReport, episodeStorageComparison: null }).status, 0);
  assert.notEqual(runPreVal({
    ...validReport,
    episodeStorageComparison: { ...validReport.episodeStorageComparison, checked: false },
  }).status, 0);

  // 5. missingInRebuild ausente ou não array
  assert.notEqual(runPreVal({
    ...validReport,
    episodeStorageComparison: { ...validReport.episodeStorageComparison, missingInRebuild: null },
  }).status, 0);

  // 6. Quantidade inesperada de animes (ex: 1 ou 3)
  assert.notEqual(runPreVal({
    ...validReport,
    episodeStorageComparison: {
      ...validReport.episodeStorageComparison,
      missingInRebuild: { ...validReport.episodeStorageComparison.missingInRebuild, animes: ["anime-1"] },
    },
  }).status, 0);
  assert.notEqual(runPreVal({
    ...validReport,
    episodeStorageComparison: {
      ...validReport.episodeStorageComparison,
      missingInRebuild: {
        ...validReport.episodeStorageComparison.missingInRebuild,
        animes: ["a1", "a2", "a3"],
      },
    },
  }).status, 0);

  // 7. Quantidade inesperada de episódios (ex: 25 ou 27)
  assert.notEqual(runPreVal({
    ...validReport,
    episodeStorageComparison: {
      ...validReport.episodeStorageComparison,
      missingInRebuild: {
        ...validReport.episodeStorageComparison.missingInRebuild,
        episodes: Array.from({ length: 25 }, (_, i) => `ep-${i}`),
      },
    },
  }).status, 0);
  assert.notEqual(runPreVal({
    ...validReport,
    episodeStorageComparison: {
      ...validReport.episodeStorageComparison,
      missingInRebuild: {
        ...validReport.episodeStorageComparison.missingInRebuild,
        episodes: Array.from({ length: 27 }, (_, i) => `ep-${i}`),
      },
    },
  }).status, 0);

  // 8. Divergência em showInRecent
  assert.notEqual(runPreVal({
    ...validReport,
    episodeStorageComparison: {
      ...validReport.episodeStorageComparison,
      divergences: {
        ...validReport.episodeStorageComparison.divergences,
        showInRecent: [{ id: "anime-1" }],
      },
    },
  }).status, 0);

  // 10. missingInRebuild.animes ausente ou não array
  assert.notEqual(runPreVal({
    ...validReport,
    episodeStorageComparison: {
      ...validReport.episodeStorageComparison,
      missingInRebuild: { episodes: validReport.episodeStorageComparison.missingInRebuild.episodes },
    },
  }).status, 0);
  assert.notEqual(runPreVal({
    ...validReport,
    episodeStorageComparison: {
      ...validReport.episodeStorageComparison,
      missingInRebuild: { ...validReport.episodeStorageComparison.missingInRebuild, animes: "not-an-array" },
    },
  }).status, 0);

  // 11. missingInRebuild.episodes ausente ou não array
  assert.notEqual(runPreVal({
    ...validReport,
    episodeStorageComparison: {
      ...validReport.episodeStorageComparison,
      missingInRebuild: { animes: validReport.episodeStorageComparison.missingInRebuild.animes },
    },
  }).status, 0);
  assert.notEqual(runPreVal({
    ...validReport,
    episodeStorageComparison: {
      ...validReport.episodeStorageComparison,
      missingInRebuild: { ...validReport.episodeStorageComparison.missingInRebuild, episodes: "not-an-array" },
    },
  }).status, 0);
});

test("limpeza de relatórios temporários ocorre apenas em caso de sucesso (preservando evidências na falha)", () => {
  const { parsed } = loadWorkflow();
  const applyJob = parsed.jobs["apply-rebuild"];
  const cleanupStep = applyJob.steps.find((s) =>
    /Limpar relatórios temporários/i.test(s.name),
  );
  assert.ok(cleanupStep, "Step de limpeza deve existir");
  assert.equal(cleanupStep.if, "success()", "Cleanup deve ser executado apenas em success() para preservar evidências na falha");
});

test("upload de relatórios de diagnóstico em caso de falha está configurado com actions/upload-artifact@v4", () => {
  const { parsed } = loadWorkflow();
  const applyJob = parsed.jobs["apply-rebuild"];
  const uploadStep = applyJob.steps.find((s) =>
    s.uses?.startsWith("actions/upload-artifact@v4"),
  );
  assert.ok(uploadStep, "Step actions/upload-artifact@v4 deve existir no job apply-rebuild");
  assert.equal(uploadStep.if, "failure()", "Upload de diagnóstico deve ser executado em if: failure()");
  assert.equal(uploadStep.with?.["name"], "hikari-admin-rebuild-diagnostics");
  assert.equal(uploadStep.with?.["retention-days"], 7);
  assert.equal(uploadStep.with?.["if-no-files-found"], "warn");
  assert.ok(uploadStep.with?.["path"]?.includes("pre-dry-run.json"), "Path deve incluir pre-dry-run.json");
  assert.ok(uploadStep.with?.["path"]?.includes("post-dry-run.json"), "Path deve incluir post-dry-run.json");
});
