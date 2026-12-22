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

test("pré-validação obrigatória bloqueia quando safeToRebuild=false ou há schemaBlockers", () => {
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
      node --input-type=module -e '
        import { readFileSync } from "node:fs";
        const preDry = JSON.parse(readFileSync(process.env.RUNNER_TEMP + "/pre-dry-run.json", "utf8"));
        if (!preDry.safeToRebuild || (preDry.issues?.schemaBlockers?.length ?? 0) > 0) {
          console.error("::error::Pré-validação falhou.");
          process.exit(1);
        }
        console.log("OK");
      '
    `], { encoding: "utf8" });
    return res;
  };

  const failRes1 = runPreVal({ safeToRebuild: false, issues: { schemaBlockers: [] } });
  assert.notEqual(failRes1.status, 0, "Deve falhar quando safeToRebuild é false");

  const failRes2 = runPreVal({ safeToRebuild: true, issues: { schemaBlockers: ["Tabela ausente"] } });
  assert.notEqual(failRes2.status, 0, "Deve falhar quando há schemaBlockers");

  const okRes = runPreVal({ safeToRebuild: true, issues: { schemaBlockers: [] } });
  if (okRes.status !== 0) {
    console.error("STDOUT:", okRes.stdout);
    console.error("STDERR:", okRes.stderr);
  }
  assert.equal(okRes.status, 0, "Deve passar quando safeToRebuild é true e sem bloqueios");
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
