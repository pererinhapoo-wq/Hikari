import fs from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import type { Sql } from "@/lib/db";
import {
  socialFollowUser,
  socialUnfollowUser,
} from "@/lib/social-mutations";

export interface QueryMetrics {
  totalQueries: number;
  coreQueries: number;
  socialQueries: number;
  profileQueries: number;
  sqlDurationMs: number;
  coreDurationMs: number;
  socialDurationMs: number;
  lockWaitMs: number;
  queries: { db: string; text: string; durationMs: number }[];
}

export function createInstrumentedSql(pg: PGlite, dbName: string, metrics: QueryMetrics): Sql {
  const run = async <T = Record<string, unknown>>(text: string, params: unknown[] = []): Promise<T[]> => {
    const start = performance.now();
    const res = await pg.query<T>(text, params);
    const duration = performance.now() - start;

    metrics.totalQueries++;
    metrics.sqlDurationMs += duration;
    if (dbName === "core") {
      metrics.coreQueries++;
      metrics.coreDurationMs += duration;
    } else if (dbName === "social") {
      metrics.socialQueries++;
      metrics.socialDurationMs += duration;
      if (text.includes("pg_advisory_xact_lock") || text.includes("FOR UPDATE")) {
        metrics.lockWaitMs += duration;
      }
    } else if (dbName === "profile") {
      metrics.profileQueries++;
    }

    metrics.queries.push({
      db: dbName,
      text: text.slice(0, 100).replace(/\s+/g, " ").trim(),
      durationMs: duration,
    });

    return res.rows;
  };

  const sqlFn = (async <T = Record<string, unknown>>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<T[]> => {
    let query = strings[0];
    const params: unknown[] = [];
    for (let i = 0; i < values.length; i++) {
      params.push(values[i]);
      query += `$${params.length}${strings[i + 1]}`;
    }
    return run<T>(query, params);
  }) as unknown as Sql;

  sqlFn.query = run;
  sqlFn.transaction = async <T>(fn: (tx: Sql) => Promise<T>): Promise<T> => {
    return pg.transaction(async (tx) => {
      const txRun = async <R = Record<string, unknown>>(text: string, params: unknown[] = []): Promise<R[]> => {
        const start = performance.now();
        const res = await tx.query<R>(text, params);
        const duration = performance.now() - start;
        metrics.totalQueries++;
        metrics.sqlDurationMs += duration;
        if (dbName === "core") {
          metrics.coreQueries++;
          metrics.coreDurationMs += duration;
        } else if (dbName === "social") {
          metrics.socialQueries++;
          metrics.socialDurationMs += duration;
          if (text.includes("pg_advisory_xact_lock") || text.includes("FOR UPDATE")) {
            metrics.lockWaitMs += duration;
          }
        }
        metrics.queries.push({
          db: dbName,
          text: text.slice(0, 100).replace(/\s+/g, " ").trim(),
          durationMs: duration,
        });
        return res.rows;
      };

      const txSql = (async <R = Record<string, unknown>>(
        strings: TemplateStringsArray,
        ...values: unknown[]
      ): Promise<R[]> => {
        let query = strings[0];
        const params: unknown[] = [];
        for (let i = 0; i < values.length; i++) {
          params.push(values[i]);
          query += `$${params.length}${strings[i + 1]}`;
        }
        return txRun<R>(query, params);
      }) as unknown as Sql;
      txSql.query = txRun;
      return fn(txSql);
    });
  };

  return sqlFn;
}

export async function setupBenchmarkDbs() {
  const corePg = new PGlite();
  const socialPg = new PGlite();
  const profilePg = new PGlite();

  await corePg.exec(`
    CREATE TABLE IF NOT EXISTS "user" (
      "id" text PRIMARY KEY,
      "name" text,
      "email" text,
      "emailVerified" boolean DEFAULT false,
      "createdAt" timestamptz DEFAULT now(),
      "updatedAt" timestamptz DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS "profile" (
      "userId" text PRIMARY KEY,
      "nick" text UNIQUE,
      "displayName" text,
      "avatarUrl" text,
      "accountType" text DEFAULT 'public',
      "allowFollowers" boolean DEFAULT true,
      "createdAt" timestamptz DEFAULT now(),
      "updatedAt" timestamptz DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS "user_block" (
      "blockerId" text NOT NULL,
      "blockedId" text NOT NULL,
      "createdAt" timestamptz DEFAULT now(),
      PRIMARY KEY ("blockerId", "blockedId")
    );

    CREATE TABLE IF NOT EXISTS "notification" (
      "id" text PRIMARY KEY,
      "userId" text NOT NULL,
      "actorId" text,
      "type" text NOT NULL,
      "message" text NOT NULL,
      "dedupKey" text UNIQUE,
      "read" boolean DEFAULT false,
      "createdAt" timestamptz DEFAULT now()
    );
  `);

  const coreBlockOutboxMigration = fs.readFileSync(
    path.join(process.cwd(), "migrations/0055_core_block_outbox.sql"),
    "utf8",
  );
  await corePg.exec(coreBlockOutboxMigration);

  const migration1 = fs.readFileSync(
    path.join(process.cwd(), "migrations/social/0001_social_follow.sql"),
    "utf8",
  );
  const migration2 = fs.readFileSync(
    path.join(process.cwd(), "migrations/social/0002_social_outbox.sql"),
    "utf8",
  );
  const migration3 = fs.readFileSync(
    path.join(process.cwd(), "migrations/social/0003_social_ledger.sql"),
    "utf8",
  );
  await socialPg.exec(migration1);
  await socialPg.exec(migration2);
  await socialPg.exec(migration3);

  const profileBaseMigration = fs.readFileSync(
    path.join(process.cwd(), "migrations/profile/0001_profile_base.sql"),
    "utf8",
  );
  await profilePg.exec(profileBaseMigration);

  // Seed sample users
  await corePg.exec(`
    INSERT INTO "user" ("id", "name") VALUES
      ('u_alice', 'Alice'),
      ('u_bob', 'Bob');
  `);
  await profilePg.exec(`
    INSERT INTO "profile" ("userId", "nick", "displayName", "accountType", "allowFollowers") VALUES
      ('u_alice', 'alice', 'Alice Wonderland', 'public', true),
      ('u_bob', 'bob', 'Bob Builder', 'public', true);
  `);

  return { corePg, socialPg, profilePg };
}

async function runBenchmark() {
  const { corePg, socialPg, profilePg } = await setupBenchmarkDbs();

  const metricsFollow: QueryMetrics = {
    totalQueries: 0,
    coreQueries: 0,
    socialQueries: 0,
    profileQueries: 0,
    sqlDurationMs: 0,
    coreDurationMs: 0,
    socialDurationMs: 0,
    lockWaitMs: 0,
    queries: [],
  };

  const coreSqlFollow = createInstrumentedSql(corePg, "core", metricsFollow);
  const socialSqlFollow = createInstrumentedSql(socialPg, "social", metricsFollow);
  const profileSqlFollow = createInstrumentedSql(profilePg, "profile", metricsFollow);

  const startFollow = performance.now();
  const followRes = await socialFollowUser({
    viewerId: "u_bob",
    targetUserId: "u_alice",
    coreSqlOverride: coreSqlFollow,
    socialSqlOverride: socialSqlFollow,
    profileSqlOverride: profileSqlFollow,
  });
  const followDurationMs = performance.now() - startFollow;

  console.log("=== BENCHMARK SEGUIR (Follow) ===");
  console.log(`Tempo total da mutation: ${followDurationMs.toFixed(2)} ms`);
  console.log(`Status retornado: ${followRes.status}, followersCount: ${followRes.followersCount}`);
  console.log(`Total de consultas SQL: ${metricsFollow.totalQueries}`);
  console.log(`  - Consultas ao CORE: ${metricsFollow.coreQueries} (${metricsFollow.coreDurationMs.toFixed(2)} ms)`);
  console.log(`  - Consultas ao SOCIAL: ${metricsFollow.socialQueries} (${metricsFollow.socialDurationMs.toFixed(2)} ms)`);
  console.log(`  - Consultas ao PROFILE: ${metricsFollow.profileQueries}`);
  console.log(`  - Tempo em queries SQL: ${metricsFollow.sqlDurationMs.toFixed(2)} ms`);
  console.log(`  - Tempo aguardando locks / FOR UPDATE: ${metricsFollow.lockWaitMs.toFixed(2)} ms`);

  // Unfollow benchmark
  const metricsUnfollow: QueryMetrics = {
    totalQueries: 0,
    coreQueries: 0,
    socialQueries: 0,
    profileQueries: 0,
    sqlDurationMs: 0,
    coreDurationMs: 0,
    socialDurationMs: 0,
    lockWaitMs: 0,
    queries: [],
  };

  const coreSqlUnfollow = createInstrumentedSql(corePg, "core", metricsUnfollow);
  const socialSqlUnfollow = createInstrumentedSql(socialPg, "social", metricsUnfollow);
  const profileSqlUnfollow = createInstrumentedSql(profilePg, "profile", metricsUnfollow);

  const startUnfollow = performance.now();
  const unfollowRes = await socialUnfollowUser({
    viewerId: "u_bob",
    targetUserId: "u_alice",
    coreSqlOverride: coreSqlUnfollow,
    socialSqlOverride: socialSqlUnfollow,
  });
  const unfollowDurationMs = performance.now() - startUnfollow;

  console.log("\n=== BENCHMARK DEIXAR DE SEGUIR (Unfollow) ===");
  console.log(`Tempo total da mutation: ${unfollowDurationMs.toFixed(2)} ms`);
  console.log(`Status retornado: ${unfollowRes.status}, followersCount: ${unfollowRes.followersCount}`);
  console.log(`Total de consultas SQL: ${metricsUnfollow.totalQueries}`);
  console.log(`  - Consultas ao CORE: ${metricsUnfollow.coreQueries} (${metricsUnfollow.coreDurationMs.toFixed(2)} ms)`);
  console.log(`  - Consultas ao SOCIAL: ${metricsUnfollow.socialQueries} (${metricsUnfollow.socialDurationMs.toFixed(2)} ms)`);
  console.log(`  - Tempo em queries SQL: ${metricsUnfollow.sqlDurationMs.toFixed(2)} ms`);
  console.log(`  - Tempo aguardando locks / FOR UPDATE: ${metricsUnfollow.lockWaitMs.toFixed(2)} ms`);

  console.log("\n--- DETALHAMENTO DE CONSULTAS SEGUIR ---");
  metricsFollow.queries.forEach((q, i) => {
    console.log(`[${i + 1}] [${q.db.toUpperCase()}] (${q.durationMs.toFixed(2)}ms) ${q.text}`);
  });

  console.log("\n--- DETALHAMENTO DE CONSULTAS DEIXAR DE SEGUIR ---");
  metricsUnfollow.queries.forEach((q, i) => {
    console.log(`[${i + 1}] [${q.db.toUpperCase()}] (${q.durationMs.toFixed(2)}ms) ${q.text}`);
  });
}

// Only execute benchmark if run directly
if (process.argv[1]?.includes("benchmark-social-latency")) {
  runBenchmark().catch((err) => {
    console.error("Erro no benchmark:", err);
    process.exit(1);
  });
}
