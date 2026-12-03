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
