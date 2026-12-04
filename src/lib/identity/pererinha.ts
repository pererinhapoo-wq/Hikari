export const PERERINHA_USER_ID = "8lEvwv6wHS1LAnzBzrQ32lUDPupXeEsN" as const;

/**
 * Identificação canônica do administrador/fundador Pererinha.
 * Verifica exclusivamente o ID permanente no banco de dados ("8lEvwv6wHS1LAnzBzrQ32lUDPupXeEsN"),
 * nunca por nick, displayName ou correspondência textual arbitrária.
 */
export function isPererinhaUser(userId?: string | null): boolean {
  if (typeof userId !== "string") return false;
  return userId.trim() === PERERINHA_USER_ID;
}

export type VerifiedPresentation = "pererinha" | "blue" | "none";

/**
 * Resolve qual apresentação de verificado deve ser exibida para um usuário.
 * - "pererinha": exclusivo e permanente para o ID canônico de Pererinha (nunca nick, nome ou e-mail).
 * - "blue": selo verificado azul concedido individualmente a usuários selecionados.
 * - "none": nenhum selo de verificado.
 */
export function resolveVerifiedPresentation(params: {
  userId?: string | null;
  verifiedBlue?: boolean | null;
}): VerifiedPresentation {
  if (isPererinhaUser(params.userId)) {
    return "pererinha";
  }
  if (params.verifiedBlue === true) {
    return "blue";
  }
  return "none";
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

export interface ReplyTargetIdentityInput {
  depth: number;
  content: string;
  parentUserId?: string | null;
  parentUserNick?: string | null;
  parentUserName?: string | null;
}

export interface ReplyTargetIdentityResult {
  replyToName: string;
  replyToUserId: string | undefined;
}

function normalizeMentionComparable(value?: string | null): string {
  return typeof value === "string"
    ? value.trim().replace(/^@+/, "").toLowerCase()
    : "";
}

/**
 * Resolve com segurança o destinatário exibido no selo "Em resposta a ..."
 * sem depender de igualdade frágil com o nome completo e sem atribuir a
 * identidade de Pererinha a terceiros mencionados no texto.
 */
export function resolveReplyTargetIdentity({
  depth,
  content,
  parentUserId,
  parentUserNick,
  parentUserName,
}: ReplyTargetIdentityInput): ReplyTargetIdentityResult {
  const cleanParentId =
    typeof parentUserId === "string" && parentUserId.trim()
      ? parentUserId.trim()
      : undefined;
  const fallbackName =
    typeof parentUserName === "string" && parentUserName.trim()
      ? parentUserName.trim()
      : "Usuário";

  const mentionMatch =
    depth === 1 ? content.match(/^@([^\s:,]+)/) : null;

  if (!mentionMatch) {
    return {
      replyToName: fallbackName,
      replyToUserId: cleanParentId,
    };
  }

  const rawMention = mentionMatch[1];
  const cleanMention = normalizeMentionComparable(rawMention);
  const cleanNick = normalizeMentionComparable(parentUserNick);
  const cleanName = normalizeMentionComparable(parentUserName);
  const nameTokens = cleanName ? cleanName.split(/\s+/).filter(Boolean) : [];
  const firstNameToken = nameTokens[0] ?? "";
  const underscoreName = nameTokens.join("_");
  const compactName = nameTokens.join("");

  const matchesParent = Boolean(
    cleanMention &&
      ((cleanNick && cleanMention === cleanNick) ||
        (cleanName && cleanMention === cleanName) ||
        (firstNameToken && cleanMention === firstNameToken) ||
        (underscoreName && cleanMention === underscoreName) ||
        (compactName && cleanMention === compactName) ||
        (isPererinhaUser(cleanParentId) && cleanMention === "pererinha")),
  );

  return {
    replyToName: rawMention,
    replyToUserId: matchesParent ? cleanParentId : undefined,
  };
}

export interface NotificationActorPrefixInput {
  actorId?: string | null;
  actorName?: string | null;
  actorNick?: string | null;
  message: string;
}

export interface NotificationActorPrefixResult {
  prefix: string;
  rest: string;
}

/**
 * Extrai o prefixo do ator no início da mensagem da notificação apenas quando há
 * `actorId` confiável disponível, aceitando tanto `actorName` (displayName)
 * quanto `actorNick` usados na gravação da notificação.
 */
export function extractNotificationActorPrefix({
  actorId,
  actorName,
  actorNick,
  message,
}: NotificationActorPrefixInput): NotificationActorPrefixResult | null {
  if (typeof actorId !== "string" || !actorId.trim() || !message) {
    return null;
  }

  const cleanActorName =
    typeof actorName === "string" ? actorName.trim() : "";
  const cleanActorNick =
    typeof actorNick === "string" ? actorNick.trim().replace(/^@+/, "") : "";

  const candidates = Array.from(
    new Set(
      [
        cleanActorName,
        cleanActorNick,
        cleanActorNick ? `@${cleanActorNick}` : "",
      ].filter(Boolean),
    ),
  );

  for (const candidate of candidates) {
    if (message.startsWith(`${candidate} `)) {
      return {
        prefix: candidate,
        rest: message.slice(candidate.length),
      };
    }
  }

  return null;
}

