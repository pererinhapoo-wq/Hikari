import { captcha } from "better-auth/plugins";

export interface TurnstileResolutionInput {
  turnstileSecretKey?: string;
  isProduction: boolean;
  siteVerifyURLOverride?: string;
}

/**
 * Resolve o plugin nativo `captcha` do Better Auth para Cloudflare Turnstile.
 *
 * Regras de segurança por ambiente:
 * - Em produção (`isProduction === true`): a proteção é SEMPRE obrigatória
 *   (fail-closed). Mesmo se `TURNSTILE_SECRET_KEY` estiver ausente por falha de
 *   provisionamento, o plugin permanece registrado com `secretKey: ""` para
 *   rejeitar todas as tentativas sem bypass silencioso.
 * - Em desenvolvimento / preview (`isProduction === false`): o plugin é ativado
 *   explicitamente quando `TURNSTILE_SECRET_KEY` (ou `siteVerifyURLOverride` em
 *   testes) está presente; caso contrário, não bloqueia previews locais sem
 *   credenciais configuradas.
 *
 * Protege automaticamente os 3 endpoints padrão do Better Auth:
 * - `/sign-in/email`
 * - `/sign-up/email`
 * - `/request-password-reset`
 */
export function resolveTurnstilePlugin(input: TurnstileResolutionInput) {
  const secretKey = input.turnstileSecretKey?.trim() ?? "";

  if (input.isProduction) {
    if (!secretKey) {
      console.error(
        "[auth] TURNSTILE_SECRET_KEY ausente em produção — validação de CAPTCHA permanecerá em modo fail-closed.",
      );
    }

    return captcha({
      provider: "cloudflare-turnstile",
      secretKey,
      ...(input.siteVerifyURLOverride
        ? { siteVerifyURLOverride: input.siteVerifyURLOverride }
        : {}),
    });
  }

  if (!secretKey) {
    return null;
  }

  return captcha({
    provider: "cloudflare-turnstile",
    secretKey,
    ...(input.siteVerifyURLOverride
      ? { siteVerifyURLOverride: input.siteVerifyURLOverride }
      : {}),
  });
}

export function isTurnstileProductionRuntime(params: {
  vercelEnv?: string;
  isDeployed: boolean;
  authDisabled: boolean;
  nodeEnv?: string;
}): boolean {
  if (params.vercelEnv === "production") {
    return true;
  }
  if (params.vercelEnv === "preview") {
    return false;
  }
  if (params.nodeEnv === "test") {
    return false;
  }
  return params.isDeployed && !params.authDisabled;
}

const CLOUDFLARE_TURNSTILE_SITEVERIFY_URL =
  "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const DEFAULT_SITEVERIFY_TIMEOUT_MS = 5000;

export type TurnstileVerifyCode =
  | "OK"
  | "MISSING_RESPONSE"
  | "TURNSTILE_MISCONFIGURED"
  | "TURNSTILE_UNCONFIGURED"
  | "VERIFICATION_FAILED"
  | "ACTION_MISMATCH"
  | "CLOUDFLARE_UNAVAILABLE";

export type TurnstileVerifyResult =
  | {
      ok: true;
      code: "OK";
      hostname?: string;
      action?: string;
    }
  | {
      ok: false;
      code: Exclude<TurnstileVerifyCode, "OK">;
      status: 400 | 403 | 500 | 503;
      errorCodes?: string[];
    };

export interface VerifyTurnstileTokenInput {
  token?: string | null;
  secretKey?: string;
  isProduction?: boolean;
  siteVerifyURLOverride?: string;
  remoteIp?: string;
  expectedAction?: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}

/**
 * Validação server-only reutilizável contra o endpoint oficial Siteverify do Cloudflare Turnstile.
 * Nunca expõe TURNSTILE_SECRET_KEY e falha de modo fechado (fail-closed).
 */
export async function verifyTurnstileToken(
  input: VerifyTurnstileTokenInput,
): Promise<TurnstileVerifyResult> {
  const token = input.token?.trim() ?? "";
  if (!token) {
    return {
      ok: false,
      code: "MISSING_RESPONSE",
      status: 400,
    };
  }

  const isProd =
    input.isProduction ??
    isTurnstileProductionRuntime({
      vercelEnv: process.env.VERCEL_ENV?.trim(),
      isDeployed:
        Boolean(process.env.VERCEL?.trim()) ||
        Boolean(process.env.DATABASE_URL_CORE_2?.trim()),
      authDisabled: process.env.VITE_AUTH_ENABLED === "false",
      nodeEnv: process.env.NODE_ENV?.trim(),
    });

  const secretKey =
    input.secretKey !== undefined
      ? input.secretKey.trim()
      : (process.env.TURNSTILE_SECRET_KEY?.trim() ?? "");

  if (!secretKey) {
    if (isProd) {
      console.error(
        "[turnstile] TURNSTILE_SECRET_KEY ausente em produção — validação em modo fail-closed.",
      );
      return {
        ok: false,
        code: "TURNSTILE_MISCONFIGURED",
        status: 500,
      };
    }
    return {
      ok: false,
      code: "TURNSTILE_UNCONFIGURED",
      status: 503,
    };
  }

  const siteVerifyUrl =
    !isProd && input.siteVerifyURLOverride?.trim()
      ? input.siteVerifyURLOverride.trim()
      : !isProd && process.env.TURNSTILE_SITEVERIFY_URL_OVERRIDE?.trim()
        ? process.env.TURNSTILE_SITEVERIFY_URL_OVERRIDE.trim()
        : CLOUDFLARE_TURNSTILE_SITEVERIFY_URL;

  const fetchImpl = input.fetchFn ?? fetch;
  const bodyPayload: Record<string, string> = {
    secret: secretKey,
    response: token,
  };
  if (input.remoteIp?.trim()) {
    bodyPayload.remoteip = input.remoteIp.trim();
  }

  try {
    const res = await fetchImpl(siteVerifyUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(bodyPayload),
      signal: AbortSignal.timeout(
        input.timeoutMs ?? DEFAULT_SITEVERIFY_TIMEOUT_MS,
      ),
    });

    if (!res.ok) {
      return {
        ok: false,
        code: "CLOUDFLARE_UNAVAILABLE",
        status: 503,
      };
    }

    const parsed = (await res.json()) as {
      success?: unknown;
      hostname?: unknown;
      action?: unknown;
      "error-codes"?: unknown;
    };

    if (parsed?.success !== true) {
      const errorCodes = Array.isArray(parsed?.["error-codes"])
        ? parsed["error-codes"].filter(
            (c): c is string => typeof c === "string",
          )
        : undefined;
      return {
        ok: false,
        code: "VERIFICATION_FAILED",
        status: 403,
        ...(errorCodes ? { errorCodes } : {}),
      };
    }

    const returnedAction =
      typeof parsed.action === "string" ? parsed.action.trim() : undefined;
    if (
      input.expectedAction &&
      returnedAction &&
      returnedAction !== input.expectedAction
    ) {
      return {
        ok: false,
        code: "ACTION_MISMATCH",
        status: 403,
      };
    }

    return {
      ok: true,
      code: "OK",
      ...(typeof parsed.hostname === "string"
        ? { hostname: parsed.hostname }
        : {}),
      ...(returnedAction ? { action: returnedAction } : {}),
    };
  } catch {
    return {
      ok: false,
      code: "CLOUDFLARE_UNAVAILABLE",
      status: 503,
    };
  }
}
