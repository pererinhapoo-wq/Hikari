export type MaintenanceViewMode =
  | "admin_route"
  | "login_isolated"
  | "checking_admin"
  | "blocked"
  | "unavailable"
  | "allowed";

export interface ResolveMaintenanceViewInput {
  pathname: string;
  maintenanceActive: boolean;
  maintenanceUnavailable?: boolean;
  allowAdminBypass: boolean;
  isServerVerifiedAdmin: boolean;
  isCheckingAdmin: boolean;
}

export function isMaintenanceLoginRoute(pathname: string): boolean {
  return pathname === "/login" || pathname.startsWith("/login/");
}

export function isMaintenanceAdminRoute(pathname: string): boolean {
  return pathname === "/admin" || pathname.startsWith("/admin/");
}

/**
 * Decide qual modo de exibição o Shell deve aplicar diante do modo de manutenção.
 *
 * Regras de segurança:
 * - Rotas `/admin/*` sempre seguem para o AdminGuard (que exige sessão admin verificada no servidor).
 * - A rota `/login` permanece acessível durante a manutenção ou indisponibilidade para permitir autenticação.
 * - Falha ao ler OPERATIONS (`maintenanceUnavailable === true`) falha fechado: visitantes e usuários comuns
 *   veem o modo `"unavailable"` em vez de `"allowed"`.
 * - Visitantes não autenticados e usuários comuns autenticados veem a tela de manutenção quando ativa.
 * - Somente contas verificadas no servidor (`isServerVerifiedAdmin === true`) recebem bypass.
 */
export function resolveMaintenanceViewMode(
  input: ResolveMaintenanceViewInput,
): MaintenanceViewMode {
  if (isMaintenanceAdminRoute(input.pathname)) {
    return "admin_route";
  }

  const isUnavailable = Boolean(input.maintenanceUnavailable);
  if (!input.maintenanceActive && !isUnavailable) {
    return "allowed";
  }

  const canBypass = input.isServerVerifiedAdmin && input.allowAdminBypass;

  if (isMaintenanceLoginRoute(input.pathname)) {
    return canBypass ? "allowed" : "login_isolated";
  }

  if (canBypass) {
    return "allowed";
  }

  if (input.isCheckingAdmin) {
    return "checking_admin";
  }

  if (isUnavailable) {
    return "unavailable";
  }

  return "blocked";
}

export const COMMENTS_WRITE_PROTECTED_TABLES = [
  "comment",
  "comment_like",
  "comment_report",
  "comment_typing",
] as const;

export const COMMENTS_MAINTENANCE_ERROR_CODE = "COMMENTS_MAINTENANCE_ACTIVE";

export const DEFAULT_COMMENTS_MAINTENANCE_MESSAGE =
  "O sistema de comentários está em manutenção preventiva no momento. Escritas estão temporariamente bloqueadas; tente novamente em instantes.";

export type CommentsMaintenanceReason =
  | "ok"
  | "maintenance_mode"
  | "operations_unavailable"
  | "operations_query_failed"
  | "core_unavailable"
  | "core_query_failed"
  | "invalid_maintenance_value";

export interface CommentsMaintenanceState {
  active: boolean;
  blocked: boolean;
  failClosed: boolean;
  message: string;
  reason: CommentsMaintenanceReason;
  checkedAt: number;
}

export class CommentsMaintenanceBlockedError extends Error {
  readonly status = 503 as const;
  readonly code = COMMENTS_MAINTENANCE_ERROR_CODE;
  readonly failClosed: boolean;
  readonly reason: CommentsMaintenanceReason;
  readonly tables = COMMENTS_WRITE_PROTECTED_TABLES;

  constructor(
    message: string = DEFAULT_COMMENTS_MAINTENANCE_MESSAGE,
    options?: {
      failClosed?: boolean;
      reason?: CommentsMaintenanceReason;
    },
  ) {
    super(message);
    this.name = "CommentsMaintenanceBlockedError";
    this.failClosed = Boolean(options?.failClosed);
    this.reason = options?.reason ?? "maintenance_mode";
  }
}

export function buildCommentsMaintenanceResponse(
  input?:
    | CommentsMaintenanceBlockedError
    | Pick<CommentsMaintenanceState, "message">
    | string,
): Response {
  const rawMessage =
    typeof input === "string"
      ? input
      : input && typeof input.message === "string"
        ? input.message
        : "";
  const message = rawMessage.trim() || DEFAULT_COMMENTS_MAINTENANCE_MESSAGE;

  return Response.json(
    {
      error: message,
      message,
      code: COMMENTS_MAINTENANCE_ERROR_CODE,
      maintenance: true,
      maintenanceActive: true,
      readOnly: true,
    },
    {
      status: 503,
      headers: {
        "Cache-Control": "private, no-cache, no-store, must-revalidate",
        "Retry-After": "60",
      },
    },
  );
}

