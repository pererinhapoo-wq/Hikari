import {
  acquireAdultCacheLock,
  ADULT_LOCK_TTL_SEC,
  ADULT_REDIS_COOLDOWN_MS,
  getRedisAdultEnvelopeWithFence,
  releaseAdultCacheLock,
  setRedisAdultEnvelopeWithFence,
  type AdultRedisCallOptions,
  type AdultRedisCooldownState,
  type RedisEvalClient,
} from "@/lib/redis";

export interface AdultL1CacheRecord<T> {
  at: number;
  data: T;
  visibilityEpoch?: number;
  gen?: string;
}

export interface AdultL1Store<T> {
  get: (key: string) => AdultL1CacheRecord<T> | undefined;
  set: (key: string, entry: AdultL1CacheRecord<T>) => void;
  delete: (key: string) => void;
}

export type AdultCacheHitSource =
  | "l1"
  | "redis"
  | "redis-after-wait"
  | "built"
  | "built-fenced"
  | "stale";

export interface CoordinatedAdultCacheResult<T> {
  data: T;
  source: AdultCacheHitSource;
  gen: string | null;
}

export interface CoordinatedAdultCacheOptions<T> {
  l1Key: string;
  redisKey: string;
  genKey: string;
  lockKey: string;
  l1Store: AdultL1Store<T>;
  inFlightMap: Map<string, Promise<CoordinatedAdultCacheResult<T>>>;
  l1FreshTtlMs: number;
  l1StaleMaxAgeMs: number;
  redisTtlSec: number;
  lockTtlSec?: number;
  validate: (value: unknown) => value is T;
  build: () => Promise<T>;
  getVisibilityEpoch?: () => number;
  visibilityHealthy?: boolean;
  redisOverride?: RedisEvalClient | null;
  cooldownState?: AdultRedisCooldownState;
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

export async function runCoordinatedAdultCache<T>(
  options: CoordinatedAdultCacheOptions<T>,
): Promise<CoordinatedAdultCacheResult<T>> {
  const nowFn = options.now ?? (() => Date.now());
  const sleepFn = options.sleep ?? defaultSleep;
  const createOwnerToken =
    options.createOwnerToken ?? defaultCreateOwnerToken;
  const startVisibilityEpoch = options.getVisibilityEpoch
    ? options.getVisibilityEpoch()
    : undefined;
  const visibilityHealthy = options.visibilityHealthy !== false;

  const inspectL1 = (): {
    fresh: AdultL1CacheRecord<T> | null;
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
      // Visibilidade foi invalidada desde que esta entrada foi armazenada:
      // nunca servir L1 nem dados antigos (stale) dessa época anterior.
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
      gen: l1Initial.fresh.gen ?? null,
    };
  }

  const existingFlight = options.inFlightMap.get(options.l1Key);
  if (existingFlight) {
    return existingFlight;
  }

  const redisCallOpts: AdultRedisCallOptions = {
    redisOverride: options.redisOverride,
    cooldownState: options.cooldownState,
    cooldownMs: options.cooldownMs ?? ADULT_REDIS_COOLDOWN_MS,
    now: nowFn,
  };

  const writeL1IfSafe = (data: T, gen?: string | null): void => {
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
      gen: gen ?? undefined,
    });
  };

  const flightPromise = (async (): Promise<CoordinatedAdultCacheResult<T>> => {
    const l1ReCheck = inspectL1();
    if (l1ReCheck.fresh) {
      return {
        data: l1ReCheck.fresh.data,
        source: "l1",
        gen: l1ReCheck.fresh.gen ?? null,
      };
    }

    const validStale = l1ReCheck.stale;

    try {
      const l2 = await getRedisAdultEnvelopeWithFence<T>(
        options.redisKey,
        options.genKey,
        options.validate,
        redisCallOpts,
      );

      if (l2.status === "hit") {
        writeL1IfSafe(l2.data, l2.gen);
        return {
          data: l2.data,
          source: "redis",
          gen: l2.gen,
        };
      }

      const canUseRedisLock = l2.status === "miss";
      let ownerToken = "";
      let lockAcquired = false;
      let capturedGen = l2.gen ?? "0";

      if (canUseRedisLock) {
        ownerToken = createOwnerToken();
        const lockRes = await acquireAdultCacheLock(
          options.lockKey,
          options.genKey,
          ownerToken,
          options.lockTtlSec ?? ADULT_LOCK_TTL_SEC,
          redisCallOpts,
        );

        if (lockRes.status === "acquired") {
          lockAcquired = true;
          capturedGen = lockRes.generation || capturedGen;

          try {
            // Double-check L2 após adquirir o lock para evitar reconstrução duplicada
            const l2DoubleCheck = await getRedisAdultEnvelopeWithFence<T>(
              options.redisKey,
              options.genKey,
              options.validate,
              redisCallOpts,
            );
            if (l2DoubleCheck.status === "hit") {
              writeL1IfSafe(l2DoubleCheck.data, l2DoubleCheck.gen);
              return {
                data: l2DoubleCheck.data,
                source: "redis",
                gen: l2DoubleCheck.gen,
              };
            }
            if (l2DoubleCheck.status === "miss") {
              capturedGen = l2DoubleCheck.gen;
            }

            const freshData = await options.build();
            if (!options.validate(freshData)) {
              throw new Error(
                `[adult-cache] Resposta inválida ou vazia ao reconstruir "${options.l1Key}".`,
              );
            }

            const writeStatus = await setRedisAdultEnvelopeWithFence(
              options.redisKey,
              options.genKey,
              freshData,
              options.redisTtlSec,
              capturedGen,
              options.validate,
              redisCallOpts,
            );

            if (writeStatus === "fenced") {
              return {
                data: freshData,
                source: "built-fenced",
                gen: capturedGen,
              };
            }

            writeL1IfSafe(freshData, capturedGen);
            return {
              data: freshData,
              source: "built",
              gen: capturedGen,
            };
          } finally {
            if (lockAcquired) {
              await releaseAdultCacheLock(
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
            const polled = await getRedisAdultEnvelopeWithFence<T>(
              options.redisKey,
              options.genKey,
              options.validate,
              redisCallOpts,
            );
            if (polled.status === "hit") {
              writeL1IfSafe(polled.data, polled.gen);
              return {
                data: polled.data,
                source: "redis-after-wait",
                gen: polled.gen,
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
                gen: null,
              };
            }
          }
        }
      }

      // Fallback controlado: Redis indisponível/cooldown/falha, ou detentor anterior do lock expirou/falhou.
      // O singleflight local garante no máximo 1 reconstrução externa simultânea por instância.
      const freshData = await options.build();
      if (!options.validate(freshData)) {
        throw new Error(
          `[adult-cache] Resposta inválida ou vazia ao reconstruir "${options.l1Key}".`,
        );
      }

      if (canUseRedisLock) {
        const writeStatus = await setRedisAdultEnvelopeWithFence(
          options.redisKey,
          options.genKey,
          freshData,
          options.redisTtlSec,
          capturedGen,
          options.validate,
          redisCallOpts,
        );
        if (writeStatus === "fenced") {
          return {
            data: freshData,
            source: "built-fenced",
            gen: capturedGen,
          };
        }
      }

      writeL1IfSafe(freshData, capturedGen);
      return {
        data: freshData,
        source: "built",
        gen: capturedGen,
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
            gen: null,
          };
        }
      }
      throw err;
    }
  })();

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
