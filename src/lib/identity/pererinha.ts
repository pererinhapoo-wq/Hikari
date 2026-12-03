export const PERERINHA_USER_ID = "pererinha_id" as const;

/**
 * Identificação canônica do administrador/fundador Pererinha.
 * Verifica exclusivamente o ID permanente no banco de dados ("pererinha_id"),
 * nunca por nick, displayName ou correspondência textual arbitrária.
 */
export function isPererinhaUser(userId?: string | null): boolean {
  if (typeof userId !== "string") return false;
  return userId.trim() === PERERINHA_USER_ID;
}

/**
 * Resolve o identificador permanente utilizado na rota `/account`.
 * Prioriza o `user.id` da sessão autenticada atual para evitar que um `profile`
 * em cache ou desatualizado mascare a conta ativa, usando `profile.userId`
 * apenas como fallback.
 */
export function resolveAccountIdentityUserId(
  sessionUserId?: string | null,
  profileUserId?: string | null,
): string | undefined {
  const cleanSessionId =
    typeof sessionUserId === "string" ? sessionUserId.trim() : "";
  if (cleanSessionId) {
    return cleanSessionId;
  }

  const cleanProfileId =
    typeof profileUserId === "string" ? profileUserId.trim() : "";
  return cleanProfileId || undefined;
}
