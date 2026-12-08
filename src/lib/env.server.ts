export function env(key: string): string | undefined {
  if (typeof process === "undefined") return undefined;
  const v = process.env[key]?.trim();
  return v || undefined;
}

/**
 * Workspace preview vs deployed app. The deployer writes GROK_PROJECT_ID on
 * every publish; the sandbox preview never has it. Single source of truth for
 * the split — gate audience, gate endpoints and connector-token semantics all
 * key off this predicate.
 */
export function isWorkspacePreview(): boolean {
  return !env("GROK_PROJECT_ID");
}

export type UpstashRedisRole = "public" | "internal";

export const UPSTASH_REDIS_ENV_VARS = {
  public: {
    url: "UPSTASH_REDIS_REST_URL",
    token: "UPSTASH_REDIS_REST_TOKEN",
  },
  internal: {
    url: "UPSTASH_REDIS_REST_URL_INTERNAL",
    token: "UPSTASH_REDIS_REST_TOKEN_INTERNAL",
  },
} as const;

export interface UpstashRedisEnvStatus {
  role: UpstashRedisRole;
  urlEnvKey:
    | "UPSTASH_REDIS_REST_URL"
    | "UPSTASH_REDIS_REST_URL_INTERNAL";
  tokenEnvKey:
    | "UPSTASH_REDIS_REST_TOKEN"
    | "UPSTASH_REDIS_REST_TOKEN_INTERNAL";
  hasUrl: boolean;
  hasToken: boolean;
  configured: boolean;
  partial: boolean;
  missingKeys: string[];
  message?: string;
}

export interface UpstashRedisResolvedCredentials extends UpstashRedisEnvStatus {
  url?: string;
  token?: string;
}

function readEnvValue(
  key: string,
  envSource?: Record<string, string | undefined>,
): string | undefined {
  if (envSource) {
    const raw = envSource[key]?.trim();
    return raw || undefined;
  }
  return env(key);
}

export function formatMissingUpstashRedisEnvMessage(
  role: UpstashRedisRole,
  missingKeys: readonly string[],
  partial: boolean,
): string | undefined {
  if (missingKeys.length === 0) return undefined;
  const label = role === "internal" ? "INTERNAL" : "PUBLIC";
  const noFallbackSuffix =
    role === "internal"
      ? " Fallback para o Redis PUBLIC é proibido."
      : "";
  if (partial) {
    return `Configuração parcial do Upstash Redis ${label}: variável ausente (${missingKeys.join(", ")}).${noFallbackSuffix}`;
  }
  return `Configuração do Upstash Redis ${label} ausente: defina ${missingKeys.join(" e ")}.${noFallbackSuffix}`;
}

export function resolveUpstashRedisCredentials(
  role: UpstashRedisRole,
  envSource?: Record<string, string | undefined>,
): UpstashRedisResolvedCredentials {
  const keys = UPSTASH_REDIS_ENV_VARS[role];
  const url = readEnvValue(keys.url, envSource);
  const token = readEnvValue(keys.token, envSource);
  const hasUrl = Boolean(url);
  const hasToken = Boolean(token);
  const configured = hasUrl && hasToken;
  const partial = hasUrl !== hasToken;
  const missingKeys: string[] = [];
  if (!hasUrl) missingKeys.push(keys.url);
  if (!hasToken) missingKeys.push(keys.token);

  return {
    role,
    urlEnvKey: keys.url,
    tokenEnvKey: keys.token,
    hasUrl,
    hasToken,
    configured,
    partial,
    missingKeys,
    message: formatMissingUpstashRedisEnvMessage(role, missingKeys, partial),
    url: configured ? url : undefined,
    token: configured ? token : undefined,
  };
}

export function getUpstashRedisEnvStatus(
  role: UpstashRedisRole,
  envSource?: Record<string, string | undefined>,
): UpstashRedisEnvStatus {
  const { url: _url, token: _token, ...status } = resolveUpstashRedisCredentials(
    role,
    envSource,
  );
  return status;
}

export function getUpstashRedisPublicEnvStatus(
  envSource?: Record<string, string | undefined>,
): UpstashRedisEnvStatus {
  return getUpstashRedisEnvStatus("public", envSource);
}

export function getUpstashRedisInternalEnvStatus(
  envSource?: Record<string, string | undefined>,
): UpstashRedisEnvStatus {
  return getUpstashRedisEnvStatus("internal", envSource);
}

