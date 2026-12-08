import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  getUpstashRedisEnvStatus,
  getUpstashRedisInternalEnvStatus,
  getUpstashRedisPublicEnvStatus,
  resolveUpstashRedisCredentials,
} from "@/lib/env.server";
import {
  CALENDAR_GEN_KEY,
  InternalRedisUnavailableError,
  acquireHomeCacheLock,
  getRedisClient,
  getRedisClientByRole,
  getRedisConventionalEnvelopeWithFence,
  getRedisInternalClient,
  getRedisInternalConfigStatus,
  getRedisPublicClient,
  getRedisPublicConfigStatus,
  invalidateRedisCalendar,
  pingRedisHealth,
  pingRedisInternalHealth,
  pingRedisPublicHealth,
  recordProgressInRedis,
  releaseHomeCacheLock,
  requireRedisInternalClient,
  resetConventionalRedisCooldown,
  resetInMemoryProgressQueueForTests,
  resetRedisClientInstancesForTests,
  sanitizeRedisErrorMessage,
  setRedisConventionalEnvelopeWithFence,
  type RedisEvalClient,
} from "@/lib/redis";

const REDIS_ENV_KEYS = [
  "UPSTASH_REDIS_REST_URL",
  "UPSTASH_REDIS_REST_TOKEN",
  "UPSTASH_REDIS_REST_URL_INTERNAL",
  "UPSTASH_REDIS_REST_TOKEN_INTERNAL",
  "NODE_ENV",
] as const;

async function withTempEnv<T>(
  overrides: Partial<Record<(typeof REDIS_ENV_KEYS)[number], string | undefined>>,
  fn: () => Promise<T> | T,
): Promise<T> {
  const snapshot: Record<string, string | undefined> = {};
  for (const key of REDIS_ENV_KEYS) {
    snapshot[key] = process.env[key];
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  try {
    return await fn();
  } finally {
    for (const key of REDIS_ENV_KEYS) {
      const prev = snapshot[key];
      if (prev === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = prev;
      }
    }
  }
}

async function withMockedFetch<T>(
  handler: typeof globalThis.fetch,
  fn: () => Promise<T>,
): Promise<T> {
  const prevFetch = globalThis.fetch;
  globalThis.fetch = handler;
  try {
    return await fn();
  } finally {
    globalThis.fetch = prevFetch;
  }
}

describe("Etapa 1 — Separação de Clientes Upstash Redis (PUBLIC e INTERNAL)", () => {
  beforeEach(() => {
    resetRedisClientInstancesForTests();
    resetConventionalRedisCooldown();
    resetInMemoryProgressQueueForTests();
  });

  afterEach(() => {
    resetRedisClientInstancesForTests();
  });

  it("1. PUBLIC e INTERNAL são instâncias independentes com endpoints e tokens isolados", async () => {
    const publicUrl = "https://public-redis.upstash.test";
    const publicToken = "pub_secret_token_alpha_123";
    const internalUrl = "https://internal-redis.upstash.test";
    const internalToken = "int_secret_token_beta_456";

    await withTempEnv(
      {
        UPSTASH_REDIS_REST_URL: publicUrl,
        UPSTASH_REDIS_REST_TOKEN: publicToken,
        UPSTASH_REDIS_REST_URL_INTERNAL: internalUrl,
        UPSTASH_REDIS_REST_TOKEN_INTERNAL: internalToken,
      },
      async () => {
        const pubClient = getRedisPublicClient();
        const intClient = getRedisInternalClient();
        const legacyClient = getRedisClient();

        assert.ok(pubClient, "PUBLIC client deve ser inicializado");
        assert.ok(intClient, "INTERNAL client deve ser inicializado");
        assert.notEqual(pubClient, intClient);
        assert.equal(legacyClient, pubClient);
        assert.equal(getRedisClientByRole("public"), pubClient);
        assert.equal(getRedisClientByRole("internal"), intClient);
        assert.equal(requireRedisInternalClient(), intClient);

        const calls: Array<{ url: string; auth: string | null }> = [];
        await withMockedFetch(
          (async (input: RequestInfo | URL, init?: RequestInit) => {
            const headers = new Headers(init?.headers);
            calls.push({
              url: String(input),
              auth: headers.get("authorization"),
            });
            const isPipeline = String(input).includes("/pipeline");
            return new Response(
              JSON.stringify(isPipeline ? [{ result: "PONG" }] : { result: "PONG" }),
              {
                status: 200,
                headers: { "Content-Type": "application/json" },
              },
            );
          }) as typeof globalThis.fetch,
          async () => {
            const pubHealth = await pingRedisPublicHealth();
            const intHealth = await pingRedisInternalHealth();
            assert.equal(pubHealth.ok, true);
            assert.equal(intHealth.ok, true);
          },
        );

        assert.equal(calls.length, 2);
        assert.ok(calls[0]!.url.startsWith(publicUrl));
        assert.equal(calls[0]!.auth, `Bearer ${publicToken}`);
        assert.ok(calls[1]!.url.startsWith(internalUrl));
        assert.equal(calls[1]!.auth, `Bearer ${internalToken}`);
      },
    );
  });

  it("2. Ausência total de credenciais INTERNAL não faz fallback silencioso para PUBLIC", async () => {
    const publicUrl = "https://public-only.upstash.test";
    const publicToken = "pub_only_token_xyz";
    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };

    try {
      await withTempEnv(
        {
          UPSTASH_REDIS_REST_URL: publicUrl,
          UPSTASH_REDIS_REST_TOKEN: publicToken,
          UPSTASH_REDIS_REST_URL_INTERNAL: undefined,
          UPSTASH_REDIS_REST_TOKEN_INTERNAL: undefined,
        },
        async () => {
          const pubClient = getRedisPublicClient();
          const intClient = getRedisInternalClient();

          assert.ok(pubClient, "PUBLIC deve estar disponível");
          assert.equal(intClient, null, "INTERNAL nunca deve cair no PUBLIC");

          const status = getRedisInternalConfigStatus();
          assert.equal(status.role, "internal");
          assert.equal(status.configured, false);
          assert.equal(status.partial, false);
          assert.deepEqual(status.missingVars, [
            "UPSTASH_REDIS_REST_URL_INTERNAL",
            "UPSTASH_REDIS_REST_TOKEN_INTERNAL",
          ]);
          assert.ok(
            status.errorMessage?.includes("UPSTASH_REDIS_REST_URL_INTERNAL") &&
              status.errorMessage?.includes("UPSTASH_REDIS_REST_TOKEN_INTERNAL"),
          );

          assert.throws(
            () => requireRedisInternalClient(),
            (err: unknown) => {
              assert.ok(err instanceof InternalRedisUnavailableError);
              assert.ok(err.message.includes("UPSTASH_REDIS_REST_URL_INTERNAL"));
              assert.ok(err.message.includes("UPSTASH_REDIS_REST_TOKEN_INTERNAL"));
              assert.equal(err.message.includes(publicToken), false);
              assert.equal(err.message.includes(publicUrl), false);
              return true;
            },
          );

          const intHealth = await pingRedisInternalHealth();
          assert.equal(intHealth.configured, false);
          assert.equal(intHealth.ok, false);
          assert.equal(intHealth.status, "unconfigured");
          assert.ok(
            intHealth.error?.includes("UPSTASH_REDIS_REST_URL_INTERNAL"),
          );

          assert.ok(
            warnings.some(
              (w) =>
                w.includes("UPSTASH_REDIS_REST_URL_INTERNAL") &&
                !w.includes(publicToken) &&
                !w.includes(publicUrl),
            ),
          );
        },
      );
    } finally {
      console.warn = origWarn;
    }
  });

  it("3. Configuração parcial de INTERNAL é detectada sem fallback e sem expor tokens", async () => {
    const partialCases = [
      {
        UPSTASH_REDIS_REST_URL: "https://public.upstash.test",
        UPSTASH_REDIS_REST_TOKEN: "pub_tok_999",
        UPSTASH_REDIS_REST_URL_INTERNAL: "https://internal-partial.upstash.test",
        UPSTASH_REDIS_REST_TOKEN_INTERNAL: undefined,
        expectedMissing: ["UPSTASH_REDIS_REST_TOKEN_INTERNAL"],
        presentSecret: "https://internal-partial.upstash.test",
      },
      {
        UPSTASH_REDIS_REST_URL: "https://public.upstash.test",
        UPSTASH_REDIS_REST_TOKEN: "pub_tok_999",
        UPSTASH_REDIS_REST_URL_INTERNAL: undefined,
        UPSTASH_REDIS_REST_TOKEN_INTERNAL: "int_partial_secret_token_999",
        expectedMissing: ["UPSTASH_REDIS_REST_URL_INTERNAL"],
        presentSecret: "int_partial_secret_token_999",
      },
    ];

    for (const c of partialCases) {
      resetRedisClientInstancesForTests();
      await withTempEnv(
        {
          UPSTASH_REDIS_REST_URL: c.UPSTASH_REDIS_REST_URL,
          UPSTASH_REDIS_REST_TOKEN: c.UPSTASH_REDIS_REST_TOKEN,
          UPSTASH_REDIS_REST_URL_INTERNAL: c.UPSTASH_REDIS_REST_URL_INTERNAL,
          UPSTASH_REDIS_REST_TOKEN_INTERNAL: c.UPSTASH_REDIS_REST_TOKEN_INTERNAL,
        },
        async () => {
          assert.equal(getRedisInternalClient({ silent: true }), null);
          const status = getRedisInternalConfigStatus();
          assert.equal(status.configured, false);
          assert.equal(status.partial, true);
          assert.deepEqual(status.missingVars, c.expectedMissing);
          assert.ok(status.errorMessage?.includes(c.expectedMissing[0]!));
          assert.equal(status.errorMessage?.includes(c.presentSecret), false);

          assert.throws(
            () => requireRedisInternalClient(),
            (err: unknown) => {
              assert.ok(err instanceof InternalRedisUnavailableError);
              assert.equal(err.message.includes(c.presentSecret), false);
              assert.equal(err.message.includes("pub_tok_999"), false);
              return true;
            },
          );
        },
      );
    }
  });

  it("4. env.server helpers resolvem PUBLIC e INTERNAL isoladamente e sem vazar segredos", () => {
    const envStub = {
      UPSTASH_REDIS_REST_URL: "https://pub.upstash.test",
      UPSTASH_REDIS_REST_TOKEN: "pub_tok_secret",
      UPSTASH_REDIS_REST_URL_INTERNAL: undefined,
      UPSTASH_REDIS_REST_TOKEN_INTERNAL: "int_tok_secret",
    };

    const pubStatus = getUpstashRedisPublicEnvStatus(envStub);
    assert.equal(pubStatus.configured, true);
    assert.equal(pubStatus.partial, false);
    assert.deepEqual(pubStatus.missingKeys, []);
    assert.equal("url" in pubStatus, false);
    assert.equal("token" in pubStatus, false);

    const intStatus = getUpstashRedisInternalEnvStatus(envStub);
    assert.equal(intStatus.configured, false);
    assert.equal(intStatus.partial, true);
    assert.deepEqual(intStatus.missingKeys, [
      "UPSTASH_REDIS_REST_URL_INTERNAL",
    ]);
    assert.ok(intStatus.message?.includes("UPSTASH_REDIS_REST_URL_INTERNAL"));
    assert.equal(intStatus.message?.includes("int_tok_secret"), false);
    assert.equal(intStatus.message?.includes("pub_tok_secret"), false);

    const intCreds = resolveUpstashRedisCredentials("internal", envStub);
    assert.equal(intCreds.configured, false);
    assert.equal(intCreds.url, undefined);
    assert.equal(intCreds.token, undefined);

    const pubCreds = getUpstashRedisEnvStatus("public", envStub);
    assert.equal(pubCreds.configured, true);
  });

  it("5. sanitizeRedisErrorMessage redaciona URLs e tokens de PUBLIC e INTERNAL", async () => {
    await withTempEnv(
      {
        UPSTASH_REDIS_REST_URL: "https://pub-leak.upstash.io",
        UPSTASH_REDIS_REST_TOKEN: "pub_leak_token_111",
        UPSTASH_REDIS_REST_URL_INTERNAL: "https://int-leak.upstash.io",
        UPSTASH_REDIS_REST_TOKEN_INTERNAL: "int_leak_token_222",
      },
      () => {
        const sanitized = sanitizeRedisErrorMessage(
          new Error(
            "Falha ao conectar em https://int-leak.upstash.io com Bearer int_leak_token_222 e https://pub-leak.upstash.io token=pub_leak_token_111",
          ),
        );
        assert.equal(sanitized.errorMessage.includes("int-leak.upstash.io"), false);
        assert.equal(sanitized.errorMessage.includes("int_leak_token_222"), false);
        assert.equal(sanitized.errorMessage.includes("pub-leak.upstash.io"), false);
        assert.equal(sanitized.errorMessage.includes("pub_leak_token_111"), false);
      },
    );
  });

  it("6. Regressão: funções Redis existentes (fencing, locks, invalidação, progress, ping) continuam preservadas", async () => {
    const store = new Map<string, string>();
    const gens = new Map<string, number>();

    const mockClient: RedisEvalClient & {
      set: (
        key: string,
        val: string,
        opts?: { nx?: boolean; ex?: number },
      ) => Promise<"OK" | null>;
      incr: (key: string) => Promise<number>;
    } = {
      async set(key, val, opts) {
        if (opts?.nx && store.has(key)) return null;
        store.set(key, val);
        return "OK";
      },
      async incr(key) {
        const next = (gens.get(key) ?? 0) + 1;
        gens.set(key, next);
        store.set(key, String(next));
        return next;
      },
      async del(...keys) {
        let count = 0;
        for (const k of keys) {
          if (store.delete(k)) count += 1;
        }
        return count;
      },
      async eval<TArgs extends unknown[], TResult>(
        script: string,
        keys: string[],
        args: TArgs,
      ): Promise<TResult> {
        if (script.includes("GET_ENVELOPE_OR_FENCE_SCRIPT") || script.includes('local v = redis.call("GET", KEYS[1])')) {
          const val = store.get(keys[0]!);
          const out: string[] = [val ? `:${val}` : ""];
          for (let i = 1; i < keys.length; i++) {
            out.push(`:${String(gens.get(keys[i]!) ?? 0)}`);
          }
          return out as unknown as TResult;
        }
        if (script.includes('return {"inserted"}')) {
          for (let i = 1; i < keys.length; i++) {
            const cur = String(gens.get(keys[i]!) ?? 0);
            if (cur !== String(args[i + 1])) {
              return ["fenced"] as unknown as TResult;
            }
          }
          store.set(keys[0]!, String(args[0]));
          return ["inserted"] as unknown as TResult;
        }
        if (script.includes('redis.call("get", KEYS[1]) == ARGV[1]')) {
          if (store.get(keys[0]!) === String(args[0])) {
            store.delete(keys[0]!);
            return 1 as unknown as TResult;
          }
          return 0 as unknown as TResult;
        }
        if (script.includes("INCR")) {
          const next = (gens.get(keys[0]!) ?? 0) + 1;
          gens.set(keys[0]!, next);
          return next as unknown as TResult;
        }
        return null as unknown as TResult;
      },
    };

    const miss = await getRedisConventionalEnvelopeWithFence<{ ok: boolean }>(
      "hikari:test:val",
      "hikari:test:gen",
      (d): d is { ok: boolean } =>
        Boolean(d && typeof d === "object" && (d as { ok?: unknown }).ok === true),
      { redisOverride: mockClient },
    );
    assert.equal(miss.status, "miss");
    assert.deepEqual(miss.gens, ["0"]);

    const writeStatus = await setRedisConventionalEnvelopeWithFence(
      "hikari:test:val",
      "hikari:test:gen",
      { ok: true },
      60,
      miss.gens!,
      (d): d is { ok: boolean } =>
        Boolean(d && typeof d === "object" && (d as { ok?: unknown }).ok === true),
      { redisOverride: mockClient },
    );
    assert.equal(writeStatus, "inserted");

    const hit = await getRedisConventionalEnvelopeWithFence<{ ok: boolean }>(
      "hikari:test:val",
      "hikari:test:gen",
      (d): d is { ok: boolean } =>
        Boolean(d && typeof d === "object" && (d as { ok?: unknown }).ok === true),
      { redisOverride: mockClient },
    );
    assert.equal(hit.status, "hit");
    assert.deepEqual(hit.data, { ok: true });

    const lockAcquired = await acquireHomeCacheLock(
      "hikari:cache:lock:v1:test",
      "tok-1",
      15,
      { redisOverride: mockClient },
    );
    assert.equal(lockAcquired, true);
    const lockReleased = await releaseHomeCacheLock(
      "hikari:cache:lock:v1:test",
      "tok-1",
      { redisOverride: mockClient },
    );
    assert.equal(lockReleased, true);

    const inv = await invalidateRedisCalendar(mockClient);
    assert.equal(inv.ok, true);
    assert.equal(gens.get(CALENDAR_GEN_KEY), 1);

    await withTempEnv(
      {
        NODE_ENV: "development",
        UPSTASH_REDIS_REST_URL: undefined,
        UPSTASH_REDIS_REST_TOKEN: undefined,
      },
      async () => {
        const prog = await recordProgressInRedis({
          userKey: "u-reg",
          episodeId: "ep-reg",
          position: 10,
          duration: 100,
          event: "interval",
        });
        assert.equal(prog.accepted, true);
        assert.equal(prog.storage, "memory");

        const health = await pingRedisHealth();
        assert.equal(health.status, "unconfigured");
        assert.equal(getRedisPublicConfigStatus().configured, false);
      },
    );
  });
});
