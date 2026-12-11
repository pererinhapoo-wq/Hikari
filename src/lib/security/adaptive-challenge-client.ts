export type AdaptiveChallengeUiCode =
  | "CHALLENGE_REQUIRED"
  | "STEP_UP_REQUIRED"
  | "VISITOR_GATE_REQUIRED";

export type VisitorGateClientStatus =
  | "unknown"
  | "checking"
  | "trusted"
  | "required"
  | "misconfigured"
  | "network_error";

export interface AdaptiveChallengeState {
  open: boolean;
  code: AdaptiveChallengeUiCode;
  reason: string | null;
  blocking: boolean;
  gateErrorKind: "misconfigured" | "network_error" | null;
}

type ChallengeListener = (state: AdaptiveChallengeState) => void;

const listeners = new Set<ChallengeListener>();

let currentState: AdaptiveChallengeState = {
  open: false,
  code: "CHALLENGE_REQUIRED",
  reason: null,
  blocking: false,
  gateErrorKind: null,
};

let visitorTrustState: {
  status: VisitorGateClientStatus;
  expiresAtSec: number | null;
} = {
  status: "unknown",
  expiresAtSec: null,
};

let activeChallengePromise: Promise<boolean> | null = null;
let resolveActiveChallenge: ((verified: boolean) => void) | null = null;
let activeStatusCheckPromise: Promise<boolean> | null = null;

function notifyListeners() {
  for (const listener of listeners) {
    try {
      listener(currentState);
    } catch {
      /* ignore listener errors */
    }
  }
}

export function isAdaptiveChallengeCode(
  code: unknown,
): code is "CHALLENGE_REQUIRED" | "STEP_UP_REQUIRED" {
  return code === "CHALLENGE_REQUIRED" || code === "STEP_UP_REQUIRED";
}

export function extractAdaptiveChallengeFromError(error: unknown): {
  code: "CHALLENGE_REQUIRED" | "STEP_UP_REQUIRED";
  message: string;
} | null {
  if (!(error instanceof Error)) return null;
  const match = error.message.match(
    /^(CHALLENGE_REQUIRED|STEP_UP_REQUIRED):\s*(.*)$/,
  );
  if (!match) return null;
  return {
    code: match[1] as "CHALLENGE_REQUIRED" | "STEP_UP_REQUIRED",
    message:
      match[2]?.trim() || "Verificação de segurança necessária para continuar.",
  };
}

export function getAdaptiveChallengeState(): AdaptiveChallengeState {
  return currentState;
}

export function getVisitorTrustClientState(): {
  status: VisitorGateClientStatus;
  expiresAtSec: number | null;
} {
  return visitorTrustState;
}

export function subscribeAdaptiveChallenge(
  listener: ChallengeListener,
): () => void {
  listeners.add(listener);
  listener(currentState);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Abre o modal de desafio adaptativo ou gate bloqueante de visitante (single-flight:
 * chamadas simultâneas aguardam o mesmo desafio em aberto).
 */
export function requestAdaptiveTrustChallenge(options?: {
  code?: AdaptiveChallengeUiCode;
  reason?: string | null;
  blocking?: boolean;
  gateErrorKind?: "misconfigured" | "network_error" | null;
  isBrowserOverride?: boolean;
}): Promise<boolean> {
  if (!(options?.isBrowserOverride ?? typeof window !== "undefined")) {
    return Promise.resolve(false);
  }

  const nextBlocking = Boolean(
    options?.blocking ?? options?.code === "VISITOR_GATE_REQUIRED",
  );
  const nextGateErrorKind = options?.gateErrorKind ?? null;

  if (activeChallengePromise) {
    // Atualiza estado caso erro de rede/config mude enquanto o gate está aberto
    if (
      currentState.blocking !== nextBlocking ||
      currentState.gateErrorKind !== nextGateErrorKind ||
      (options?.reason !== undefined && currentState.reason !== options.reason)
    ) {
      currentState = {
        ...currentState,
        blocking: currentState.blocking || nextBlocking,
        gateErrorKind: nextGateErrorKind,
        ...(options?.reason !== undefined ? { reason: options.reason } : {}),
      };
      notifyListeners();
    }
    return activeChallengePromise;
  }

  currentState = {
    open: true,
    code: options?.code ?? "CHALLENGE_REQUIRED",
    reason: options?.reason ?? null,
    blocking: nextBlocking,
    gateErrorKind: nextGateErrorKind,
  };

  activeChallengePromise = new Promise<boolean>((resolve) => {
    resolveActiveChallenge = resolve;
  });

  notifyListeners();
  return activeChallengePromise;
}

export function settleAdaptiveTrustChallenge(
  verified: boolean,
  meta?: { expiresInSec?: number; forceClose?: boolean },
): void {
  // Em modo bloqueante de visitante, nunca fecha por Escape/backdrop sem verificação aprovada.
  if (currentState.blocking && !verified && !meta?.forceClose) {
    return;
  }

  if (verified) {
    const expiresAtSec =
      typeof meta?.expiresInSec === "number" &&
      Number.isFinite(meta.expiresInSec) &&
      meta.expiresInSec > 0
        ? Math.floor(Date.now() / 1000) + Math.floor(meta.expiresInSec)
        : visitorTrustState.expiresAtSec;

    visitorTrustState = {
      status: "trusted",
      expiresAtSec,
    };
  }

  const resolver = resolveActiveChallenge;
  resolveActiveChallenge = null;
  activeChallengePromise = null;
  currentState = {
    open: false,
    code: "CHALLENGE_REQUIRED",
    reason: null,
    blocking: false,
    gateErrorKind: null,
  };
  notifyListeners();
  if (resolver) {
    resolver(verified);
  }
}

interface TrustStatusApiResponse {
  gateRequired?: unknown;
  trusted?: unknown;
  status?: unknown;
  expiresAtSec?: unknown;
}

/**
 * Consulta o servidor (`GET /api/trust/status`) para validar o cookie HttpOnly
 * `__Host-hikari_trust` ou bot verificado. Sem variável JS confiável sozinha:
 * a decisão autoritativa sempre vem do servidor.
 */
export function ensureVisitorTrustVerified(options?: {
  force?: boolean;
  fetchFn?: typeof fetch;
  nowSec?: number;
  isBrowserOverride?: boolean;
}): Promise<boolean> {
  const isBrowser = options?.isBrowserOverride ?? typeof window !== "undefined";
  if (!isBrowser) {
    return Promise.resolve(true);
  }

  const nowSec = Math.floor(options?.nowSec ?? Date.now() / 1000);
  if (!options?.force) {
    if (
      visitorTrustState.status === "trusted" &&
      (visitorTrustState.expiresAtSec === null ||
        nowSec < visitorTrustState.expiresAtSec)
    ) {
      return Promise.resolve(true);
    }

    if (activeStatusCheckPromise) {
      return activeStatusCheckPromise;
    }
  }

  const fetchImpl = options?.fetchFn ?? fetch;

  const runCheck = async (): Promise<boolean> => {
    visitorTrustState = {
      ...visitorTrustState,
      status: "checking",
    };

    try {
      const response = await fetchImpl("/api/trust/status", {
        method: "GET",
        credentials: "include",
        cache: "no-store",
        headers: {
          Accept: "application/json",
        },
      });

      if (!response.ok) {
        visitorTrustState = { status: "network_error", expiresAtSec: null };
        return await requestAdaptiveTrustChallenge({
          code: "VISITOR_GATE_REQUIRED",
          blocking: true,
          gateErrorKind: "network_error",
          reason:
            "Não foi possível confirmar a verificação de segurança desta sessão. Tente novamente.",
          isBrowserOverride: isBrowser,
        });
      }

      const data = (await response
        .json()
        .catch(() => null)) as TrustStatusApiResponse | null;

      if (!data || typeof data.gateRequired !== "boolean") {
        visitorTrustState = { status: "network_error", expiresAtSec: null };
        return await requestAdaptiveTrustChallenge({
          code: "VISITOR_GATE_REQUIRED",
          blocking: true,
          gateErrorKind: "network_error",
          reason:
            "Resposta inválida do servidor de verificação. Tente novamente.",
          isBrowserOverride: isBrowser,
        });
      }

      if (!data.gateRequired) {
        const nextExpiresAt =
          typeof data.expiresAtSec === "number" &&
          Number.isFinite(data.expiresAtSec)
            ? Math.floor(data.expiresAtSec)
            : null;
        visitorTrustState = {
          status: "trusted",
          expiresAtSec: nextExpiresAt,
        };
        if (currentState.open && currentState.blocking) {
          settleAdaptiveTrustChallenge(true, { forceClose: true });
        }
        return true;
      }

      if (data.status === "misconfigured") {
        visitorTrustState = { status: "misconfigured", expiresAtSec: null };
        return await requestAdaptiveTrustChallenge({
          code: "VISITOR_GATE_REQUIRED",
          blocking: true,
          gateErrorKind: "misconfigured",
          reason:
            "O serviço de verificação de segurança está temporariamente indisponível.",
          isBrowserOverride: isBrowser,
        });
      }

      const reason =
        data.status === "expired"
          ? "Sua verificação de 7 dias expirou. Conclua a verificação abaixo para liberar o acesso por mais 7 dias."
          : data.status === "tampered" || data.status === "ua_mismatch"
            ? "Não foi possível validar sua sessão de segurança anterior. Conclua a verificação abaixo para continuar."
            : "Antes de acessar o HIKARI, confirme abaixo que você é uma pessoa real. A liberação vale por 7 dias neste navegador.";

      visitorTrustState = { status: "required", expiresAtSec: null };
      return await requestAdaptiveTrustChallenge({
        code: "VISITOR_GATE_REQUIRED",
        blocking: true,
        gateErrorKind: null,
        reason,
        isBrowserOverride: isBrowser,
      });
    } catch {
      visitorTrustState = { status: "network_error", expiresAtSec: null };
      return await requestAdaptiveTrustChallenge({
        code: "VISITOR_GATE_REQUIRED",
        blocking: true,
        gateErrorKind: "network_error",
        reason:
          "Falha de conexão ao validar a segurança da sessão. Tente novamente.",
        isBrowserOverride: isBrowser,
      });
    }
  };

  const checkPromise = runCheck().finally(() => {
    if (activeStatusCheckPromise === checkPromise) {
      activeStatusCheckPromise = null;
    }
  });

  activeStatusCheckPromise = checkPromise;
  return checkPromise;
}

/**
 * Revalida no servidor apenas quando o timestamp `expiresAtSec` (7 dias) tiver
 * sido atingido enquanto a aba permaneceu aberta — custo zero durante os 7 dias.
 */
export function recheckVisitorTrustIfExpired(options?: {
  nowSec?: number;
  fetchFn?: typeof fetch;
  isBrowserOverride?: boolean;
}): Promise<boolean> | null {
  const isBrowser = options?.isBrowserOverride ?? typeof window !== "undefined";
  if (!isBrowser) {
    return null;
  }
  const nowSec = Math.floor(options?.nowSec ?? Date.now() / 1000);
  if (
    visitorTrustState.status === "trusted" &&
    visitorTrustState.expiresAtSec !== null &&
    nowSec >= visitorTrustState.expiresAtSec
  ) {
    return ensureVisitorTrustVerified({
      force: true,
      fetchFn: options?.fetchFn,
      nowSec,
      isBrowserOverride: isBrowser,
    });
  }
  return null;
}

export function resetVisitorGateClientStateForTests(): void {
  activeChallengePromise = null;
  resolveActiveChallenge = null;
  activeStatusCheckPromise = null;
  visitorTrustState = {
    status: "unknown",
    expiresAtSec: null,
  };
  currentState = {
    open: false,
    code: "CHALLENGE_REQUIRED",
    reason: null,
    blocking: false,
    gateErrorKind: null,
  };
  notifyListeners();
}

/**
 * Executa fetch e, em caso de CHALLENGE_REQUIRED / STEP_UP_REQUIRED (403),
 * solicita Turnstile Managed ao usuário e repete a requisição no máximo 1 vez.
 */
export async function fetchWithAdaptiveChallenge(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  const response = await fetch(input, init);
  if (response.status !== 403 || typeof window === "undefined") {
    return response;
  }

  const payload = (await response
    .clone()
    .json()
    .catch(() => null)) as { code?: unknown; error?: unknown } | null;

  if (!payload || !isAdaptiveChallengeCode(payload.code)) {
    return response;
  }

  const verified = await requestAdaptiveTrustChallenge({
    code: payload.code,
    reason: typeof payload.error === "string" ? payload.error : null,
  });

  if (!verified) {
    return response;
  }

  return fetch(input, init);
}

/**
 * Executa uma ServerFn/chamada async e, se falhar por CHALLENGE_REQUIRED /
 * STEP_UP_REQUIRED, solicita validação no Turnstile e tenta mais 1 vez.
 */
export async function runWithAdaptiveChallenge<T>(
  action: () => Promise<T>,
): Promise<T> {
  try {
    return await action();
  } catch (error) {
    const challenge = extractAdaptiveChallengeFromError(error);
    if (!challenge || typeof window === "undefined") {
      throw error;
    }

    const verified = await requestAdaptiveTrustChallenge({
      code: challenge.code,
      reason: challenge.message,
    });

    if (!verified) {
      throw error;
    }

    return action();
  }
}
