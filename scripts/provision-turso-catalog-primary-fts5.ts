import { createClient } from "@libsql/client/web";
import {
  TURSO_CATALOG_PRIMARY_LEGACY_MIGRATIONS,
  findTursoCatalogPrimaryLegacyMigrationConflict,
  verifyTursoCatalogPrimaryReadiness,
} from "../src/lib/turso-catalog-config";
import { TURSO_CATALOG_PRIMARY_MIGRATIONS } from "../src/lib/turso-schema.server";

const EXPECTED_HISTORICAL_MIGRATIONS: Record<number, string> = {
  1: "0001_turso_public_catalog_core",
  2: "0002_turso_public_catalog_indexes",
  3: "0003_turso_catalog_additional_indexes",
};

function hasFlag(flag: string): boolean {
  return process.argv.includes(flag);
}

async function main(): Promise<void> {
  const apply = hasFlag("--apply");
  const confirm = hasFlag("--confirm");

  if (apply && !confirm) {
    throw new Error("Aplicação bloqueada: use --apply --confirm.");
  }

  const url = process.env.TURSO_CATALOG_PRIMARY_DATABASE_URL?.trim();
  const authToken = process.env.TURSO_CATALOG_PRIMARY_AUTH_TOKEN?.trim();

  if (!url || !authToken) {
    throw new Error(
      "Credenciais ausentes: TURSO_CATALOG_PRIMARY_DATABASE_URL e TURSO_CATALOG_PRIMARY_AUTH_TOKEN são obrigatórias.",
    );
  }

  console.log(
    `[turso-catalog-primary-fts5] Conectando ao hikari-catalog (${url.replace(/\/\/.*@/, "//***@")})...`,
  );

  const client = createClient({ url, authToken });
  try {
    const ping = await client.execute("SELECT 1 AS ok");
    if (Number(ping.rows[0]?.ok) !== 1) {
      throw new Error("SELECT 1 não retornou o resultado esperado no hikari-catalog.");
    }

    // 1. Ler _turso_migrations antes de qualquer alteração
    const migrationTableCheck = await client.execute(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = '_turso_migrations'`,
    );

    if (migrationTableCheck.rows.length === 0) {
      throw new Error(
        "Tabela '_turso_migrations' não encontrada no hikari-catalog. O schema base v1-v3 e o histórico legado devem estar presentes.",
      );
    }

    const migrationRows = await client.execute(
      'SELECT "version", "name" FROM "_turso_migrations" ORDER BY "version"',
    );

    const appliedMigrations = new Map<number, string>();
    for (const row of migrationRows.rows) {
      const version = Number(row.version);
      const name = String(row.name ?? "");
      if (Number.isInteger(version) && version > 0) {
        appliedMigrations.set(version, name);
      }
    }

    console.log(
      `[turso-catalog-primary-fts5] Migrations aplicadas encontradas: [${Array.from(appliedMigrations.entries())
        .map(([v, n]) => `v${v}=${n}`)
        .join(", ")}]`,
    );

    // 2. Validar nomes exatos do histórico (v1, v2, v3 e v6 legada opcional)
    for (const [vStr, expectedName] of Object.entries(EXPECTED_HISTORICAL_MIGRATIONS)) {
      const v = Number(vStr);
      const recorded = appliedMigrations.get(v);
      if (!recorded) {
        throw new Error(`Migration histórica obrigatória v${v} ("${expectedName}") ausente em _turso_migrations.`);
      }
      if (recorded !== expectedName) {
        throw new Error(
          `Conflito de migration histórica v${v}: encontrada "${recorded}", esperada exatamente "${expectedName}".`,
        );
      }
    }

    const legacyConflict = findTursoCatalogPrimaryLegacyMigrationConflict(appliedMigrations);
    if (legacyConflict) {
      throw new Error(
        `Conflito de migration legada v${legacyConflict.version}: encontrada "${legacyConflict.name}", permitida exclusivamente "${TURSO_CATALOG_PRIMARY_LEGACY_MIGRATIONS[0]?.name}".`,
      );
    }

    const v6Recorded = appliedMigrations.get(6);
    const expectedV6 = TURSO_CATALOG_PRIMARY_LEGACY_MIGRATIONS[0]?.name;
    if (v6Recorded !== undefined && v6Recorded !== expectedV6) {
      throw new Error(
        `Versão 6 registrada com nome conflitante ("${v6Recorded}"), esperado exclusivamente "${expectedV6}".`,
      );
    }

    console.log(
      "[turso-catalog-primary-fts5] Validação rigorosa dos nomes históricos executada com sucesso.",
    );

    // 3. Selecionar exclusivamente as migrações v4 e v5 e verificar conflitos antes de aplicar
    const targetMigrations = TURSO_CATALOG_PRIMARY_MIGRATIONS.filter(
      (m) => m.version === 4 || m.version === 5,
    );

    if (targetMigrations.length !== 2) {
      throw new Error("As migrações v4 e v5 não foram encontradas em TURSO_CATALOG_PRIMARY_MIGRATIONS.");
    }

    for (const migration of targetMigrations) {
      const recorded = appliedMigrations.get(migration.version);
      if (recorded !== undefined && recorded !== migration.name) {
        throw new Error(
          `Conflito crítico de migration v${migration.version}: encontrada "${recorded}", esperada "${migration.name}". Interrompendo imediatamente.`,
        );
      }
    }

    const pendingTargetMigrations = targetMigrations.filter(
      (m) => appliedMigrations.get(m.version) !== m.name,
    );

    console.log(
      `[turso-catalog-primary-fts5] Modo: ${apply ? "APPLY_SCHEMA (--apply --confirm)" : "READ_ONLY"}`,
    );
    console.log(
      `[turso-catalog-primary-fts5] Migrations alvo (v4, v5) pendentes: ${
        pendingTargetMigrations.length > 0
          ? pendingTargetMigrations.map((m) => `v${m.version}=${m.name}`).join(", ")
          : "Nenhuma (já aplicadas com sucesso)"
      }`,
    );

    if (apply && pendingTargetMigrations.length > 0) {
      for (const migration of pendingTargetMigrations) {
        // Dupla checagem antes da inserção para garantir nunca reinserir ou duplicar
        const currentRecorded = appliedMigrations.get(migration.version);
        if (currentRecorded === migration.name) {
          console.log(`[turso-catalog-primary-fts5] Migration v${migration.version} já consta como aplicada. Ignorando.`);
          continue;
        }
        if (currentRecorded !== undefined) {
          throw new Error(
            `Conflito de versão na aplicação v${migration.version}: registrada como "${currentRecorded}", esperada "${migration.name}".`,
          );
        }

        console.log(`[turso-catalog-primary-fts5] Aplicando v${migration.version} (${migration.name})...`);
        for (const statement of migration.statements) {
          await client.execute(statement);
        }

        await client.execute({
          sql: 'INSERT INTO "_turso_migrations" ("version", "name") VALUES (?, ?)',
          args: [migration.version, migration.name],
        });
        appliedMigrations.set(migration.version, migration.name);
        console.log(`[turso-catalog-primary-fts5] Migration v${migration.version} aplicada e registrada com sucesso.`);
      }
    }

    // 4. Verificação pós-execução (tabelas, triggers e histórico)
    const readiness = await verifyTursoCatalogPrimaryReadiness({
      clientOverride: client,
      searchModeOverride: "fts5_hybrid",
      bypassCache: true,
    });

    const tableResult = await client.execute(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    );
    const triggerResult = await client.execute(
      "SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name",
    );

    const tables = tableResult.rows.map((r) => String(r.name));
    const triggers = triggerResult.rows.map((r) => String(r.name));

    console.log(`[turso-catalog-primary-fts5] Tabelas no hikari-catalog: ${tables.join(", ")}`);
    console.log(`[turso-catalog-primary-fts5] Triggers no hikari-catalog: ${triggers.join(", ")}`);
    console.log(`[turso-catalog-primary-fts5] Readiness check: ${readiness.ready ? "OK (PRONTO)" : "INCOMPLETO"}`);

    if (!readiness.ready) {
      console.error(`[turso-catalog-primary-fts5] Erro de readiness: ${readiness.errorMessage ?? "desconhecido"}`);
      if (!apply) {
        console.log(
          "[turso-catalog-primary-fts5] Dica: execute com 'npx tsx scripts/provision-turso-catalog-primary-fts5.ts --apply --confirm' para aplicar as migrações v4 e v5.",
        );
      }
      process.exitCode = 1;
    } else {
      console.log("[turso-catalog-primary-fts5] Operação concluída com sucesso no hikari-catalog!");
    }
  } finally {
    await client.close();
  }
}

main().catch((error) => {
  console.error(
    "[turso-catalog-primary-fts5] Falha:",
    error instanceof Error ? error.message : "erro desconhecido",
  );
  process.exitCode = 1;
});
