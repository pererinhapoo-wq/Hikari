import { createClient } from "@libsql/client/web";

type Target = {
  name: string;
  urlEnv: string;
  tokenEnv: string;
};

const targets: Target[] = [
  {
    name: "hikari-catalog",
    urlEnv: "TURSO_CATALOG_PRIMARY_DATABASE_URL",
    tokenEnv: "TURSO_CATALOG_PRIMARY_AUTH_TOKEN",
  },
  {
    name: "hikari-episodes",
    urlEnv: "TURSO_EPISODES_DATABASE_URL",
    tokenEnv: "TURSO_EPISODES_AUTH_TOKEN",
  },
  {
    name: "hikari-public-read",
    urlEnv: "TURSO_PUBLIC_READ_DATABASE_URL",
    tokenEnv: "TURSO_PUBLIC_READ_AUTH_TOKEN",
  },
];

async function main(): Promise<void> {
  let failed = false;

  for (const target of targets) {
    const url = process.env[target.urlEnv]?.trim();
    const authToken = process.env[target.tokenEnv]?.trim();

    if (!url || !authToken) {
      console.error(
        `[turso-split:check] ${target.name}: credenciais ausentes (${target.urlEnv}, ${target.tokenEnv}).`,
      );
      failed = true;
      continue;
    }

    const client = createClient({ url, authToken });
    try {
      const ping = await client.execute("SELECT 1 AS ok");
      const ok = Number(ping.rows[0]?.ok) === 1;
      if (!ok) {
        throw new Error("SELECT 1 não retornou o resultado esperado.");
      }

      const tables = await client.execute(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      );
      const tableNames = tables.rows
        .map((row) => String(row.name))
        .filter(Boolean);

      console.log(
        `[turso-split:check] ${target.name}: conectado; SELECT 1 OK; tabelas existentes: ${tableNames.length}.`,
      );
      if (tableNames.length > 0) {
        console.log(
          `[turso-split:check] ${target.name}: ${tableNames.join(", ")}`,
        );
      }
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "erro desconhecido";
      console.error(
        `[turso-split:check] ${target.name}: falha de conexão/consulta: ${message}`,
      );
      failed = true;
    } finally {
      await client.close();
    }
  }

  if (failed) {
    process.exitCode = 1;
  } else {
    console.log(
      "[turso-split:check] Os três bancos responderam. Nenhuma tabela ou dado foi alterado.",
    );
  }
}

main().catch((error) => {
  console.error(
    "[turso-split:check] erro inesperado:",
    error instanceof Error ? error.message : "erro desconhecido",
  );
  process.exitCode = 1;
});
