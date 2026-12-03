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
