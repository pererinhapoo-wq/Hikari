import {
  acquireConventionalCacheLock,
  getConventionalLockTtlSec,
  getConventionalRedisCooldownMs,
  getRedisConventionalEnvelopeWithFence,
  releaseConventionalCacheLock,
  setRedisConventionalEnvelopeWithFence,
  type ConventionalRedisCallOptions,
  type ConventionalRedisCooldownState,
  type RedisEvalClient,
} from "@/lib/redis";

export interface ConventionalL1CacheRecord<T> {
  at: number;
  data: T;
  visibilityEpoch?: number;
  gens?: string[];
}

export interface ConventionalL1Store<T> {
  get: (key: string) => ConventionalL1CacheRecord<T> | undefined;
  set: (key: string, entry: ConventionalL1CacheRecord<T>) => void;
  delete: (key: string) => void;
}

export type ConventionalCacheHitSource =
  | "l1"
  | "redis"
  | "redis-after-wait"
  | "built"
  | "built-fenced"
  | "stale";

export interface CoordinatedConventionalCacheResult<T> {
  data: T;
  source: ConventionalCacheHitSource;
  gens: string[] | null;
}

export interface CoordinatedConventionalCacheOptions<T> {
  l1Key: string;
  redisKey: string;
  genKeys: string | string[];
  lockKey: string;
  l1Store: ConventionalL1Store<T>;
  inFlightMap: Map<string, Promise<CoordinatedConventionalCacheResult<T>>>;
  l1FreshTtlMs: number;
  l1StaleMaxAgeMs: number;
  redisTtlSec: number;
  lockTtlSec?: number;
  validate: (value: unknown) => value is T;
  build: () => Promise<T>;
  getVisibilityEpoch?: () => number;
  visibilityHealthy?: boolean;
  redisOverride?: RedisEvalClient | null;
  cooldownState?: ConventionalRedisCooldownState;
  cooldownMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  lockPollAttempts?: number;
  lockPollIntervalMs?: number;
  createOwnerToken?: () => string;
}

const DEFAULT_LOCK_POLL_ATTEMPTS = 10;
const DEFAULT_LOCK_POLL_INTERVAL_MS = 200;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function defaultCreateOwnerToken(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

export async function runCoordinatedConventionalCache<T>(
  options: CoordinatedConventionalCacheOptions<T>,
): Promise<CoordinatedConventionalCacheResult<T>> {
  const nowFn = options.now ?? (() => Date.now());
  const sleepFn = options.sleep ?? defaultSleep;
  const createOwnerToken =
    options.createOwnerToken ?? defaultCreateOwnerToken;
  const startVisibilityEpoch = options.getVisibilityEpoch
    ? options.getVisibilityEpoch()
    : undefined;
  const visibilityHealthy = options.visibilityHealthy !== false;

  const inspectL1 = (): {
    fresh: ConventionalL1CacheRecord<T> | null;
    stale: T | null;
  } => {
    const entry = options.l1Store.get(options.l1Key);
    if (!entry) {
      return { fresh: null, stale: null };
    }

    if (!options.validate(entry.data)) {
      options.l1Store.delete(options.l1Key);
      return { fresh: null, stale: null };
    }

    const epochNow = options.getVisibilityEpoch
      ? options.getVisibilityEpoch()
      : startVisibilityEpoch;
    if (
      epochNow !== undefined &&
      entry.visibilityEpoch !== undefined &&
      entry.visibilityEpoch !== epochNow
    ) {
      options.l1Store.delete(options.l1Key);
      return { fresh: null, stale: null };
    }

    const age = nowFn() - entry.at;
    if (age > options.l1StaleMaxAgeMs) {
      options.l1Store.delete(options.l1Key);
      return { fresh: null, stale: null };
    }

    if (age <= options.l1FreshTtlMs) {
      return { fresh: entry, stale: entry.data };
    }

    return {
      fresh: null,
      stale: visibilityHealthy ? entry.data : null,
    };
  };

  const l1Initial = inspectL1();
  if (l1Initial.fresh) {
    return {
      data: l1Initial.fresh.data,
      source: "l1",
      gens: l1Initial.fresh.gens ?? null,
    };
  }

  const existingFlight = options.inFlightMap.get(options.l1Key);
  if (existingFlight) {
    return existingFlight;
  }

  const redisCallOpts: ConventionalRedisCallOptions = {
    redisOverride: options.redisOverride,
    cooldownState: options.cooldownState,
    cooldownMs: options.cooldownMs ?? getConventionalRedisCooldownMs(),
    now: nowFn,
  };

  const writeL1IfSafe = (data: T, gens?: string[] | null): void => {
    if (!options.validate(data)) return;
    if (options.getVisibilityEpoch && startVisibilityEpoch !== undefined) {
      if (options.getVisibilityEpoch() !== startVisibilityEpoch) {
        return;
      }
    }
    options.l1Store.set(options.l1Key, {
      at: nowFn(),
      data,
      visibilityEpoch: startVisibilityEpoch,
      gens: gens ?? undefined,
    });
  };

  const flightPromise = (
    async (): Promise<CoordinatedConventionalCacheResult<T>> => {
      const l1ReCheck = inspectL1();
      if (l1ReCheck.fresh) {
        return {
          data: l1ReCheck.fresh.data,
          source: "l1",
          gens: l1ReCheck.fresh.gens ?? null,
        };
      }

      const validStale = l1ReCheck.stale;

      try {
        const l2 = await getRedisConventionalEnvelopeWithFence<T>(
          options.redisKey,
          options.genKeys,
          options.validate,
          redisCallOpts,
        );

        if (l2.status === "hit") {
          writeL1IfSafe(l2.data, l2.gens);
          return {
            data: l2.data,
            source: "redis",
            gens: l2.gens,
          };
        }

        const canUseRedisLock = l2.status === "miss";
        let ownerToken = "";
        let lockAcquired = false;
        let capturedGens = l2.gens ?? [];

        if (canUseRedisLock) {
          ownerToken = createOwnerToken();
          const lockRes = await acquireConventionalCacheLock(
            options.lockKey,
            options.genKeys,
            ownerToken,
            options.lockTtlSec ?? getConventionalLockTtlSec(),
            redisCallOpts,
          );

          if (lockRes.status === "acquired") {
            lockAcquired = true;
            if (lockRes.generations.length > 0) {
              capturedGens = lockRes.generations;
            }

            try {
              const l2DoubleCheck = await getRedisConventionalEnvelopeWithFence<T>(
                options.redisKey,
                options.genKeys,
                options.validate,
                redisCallOpts,
              );
              if (l2DoubleCheck.status === "hit") {
                writeL1IfSafe(l2DoubleCheck.data, l2DoubleCheck.gens);
                return {
                  data: l2DoubleCheck.data,
                  source: "redis",
                  gens: l2DoubleCheck.gens,
                };
              }
              if (l2DoubleCheck.status === "miss") {
                capturedGens = l2DoubleCheck.gens;
              }

              const freshData = await options.build();
              if (!options.validate(freshData)) {
                throw new Error(
                  `[conventional-cache] Resposta inválida ou vazia ao reconstruir "${options.l1Key}".`,
                );
              }

              const writeStatus = await setRedisConventionalEnvelopeWithFence(
                options.redisKey,
                options.genKeys,
                freshData,
                options.redisTtlSec,
                capturedGens,
                options.validate,
                redisCallOpts,
              );

              if (writeStatus === "fenced") {
                return {
                  data: freshData,
                  source: "built-fenced",
                  gens: capturedGens,
                };
              }

              writeL1IfSafe(freshData, capturedGens);
              return {
                data: freshData,
                source: "built",
                gens: capturedGens,
              };
            } finally {
              if (lockAcquired) {
                await releaseConventionalCacheLock(
                  options.lockKey,
                  ownerToken,
                  redisCallOpts,
                );
              }
            }
          }

          if (lockRes.status === "busy") {
            const pollAttempts = Math.max(
              1,
              options.lockPollAttempts ?? DEFAULT_LOCK_POLL_ATTEMPTS,
            );
            const pollIntervalMs = Math.max(
              1,
              options.lockPollIntervalMs ?? DEFAULT_LOCK_POLL_INTERVAL_MS,
            );

            for (let attempt = 0; attempt < pollAttempts; attempt++) {
              await sleepFn(pollIntervalMs);
              const polled = await getRedisConventionalEnvelopeWithFence<T>(
                options.redisKey,
                options.genKeys,
                options.validate,
                redisCallOpts,
              );
              if (polled.status === "hit") {
                writeL1IfSafe(polled.data, polled.gens);
                return {
                  data: polled.data,
                  source: "redis-after-wait",
                  gens: polled.gens,
                };
              }
              if (
                polled.status === "cooldown" ||
                polled.status === "failed" ||
                polled.status === "unavailable"
              ) {
                break;
              }
            }

            if (validStale && visibilityHealthy) {
              const epochNow = options.getVisibilityEpoch
                ? options.getVisibilityEpoch()
                : startVisibilityEpoch;
              if (
                epochNow === undefined ||
                epochNow === startVisibilityEpoch
              ) {
                return {
                  data: validStale,
                  source: "stale",
                  gens: null,
                };
              }
            }
          }
        }

        const freshData = await options.build();
        if (!options.validate(freshData)) {
          throw new Error(
            `[conventional-cache] Resposta inválida ou vazia ao reconstruir "${options.l1Key}".`,
          );
        }

        if (canUseRedisLock) {
          const writeStatus = await setRedisConventionalEnvelopeWithFence(
            options.redisKey,
            options.genKeys,
            freshData,
            options.redisTtlSec,
            capturedGens,
            options.validate,
            redisCallOpts,
          );
          if (writeStatus === "fenced") {
            return {
              data: freshData,
              source: "built-fenced",
              gens: capturedGens,
            };
          }
        }

        writeL1IfSafe(freshData, capturedGens);
        return {
          data: freshData,
          source: "built",
          gens: capturedGens,
        };
      } catch (err) {
        if (validStale && visibilityHealthy) {
          const epochNow = options.getVisibilityEpoch
            ? options.getVisibilityEpoch()
            : startVisibilityEpoch;
          if (epochNow === undefined || epochNow === startVisibilityEpoch) {
            return {
              data: validStale,
              source: "stale",
              gens: null,
            };
          }
        }
        throw err;
      }
    }
  )();

  const flightRef = flightPromise;
  options.inFlightMap.set(options.l1Key, flightPromise);

  try {
    return await flightPromise;
  } finally {
    if (options.inFlightMap.get(options.l1Key) === flightRef) {
      options.inFlightMap.delete(options.l1Key);
    }
  }
}
