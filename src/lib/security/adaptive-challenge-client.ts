export type AdaptiveChallengeUiCode = "CHALLENGE_REQUIRED" | "STEP_UP_REQUIRED";

export interface AdaptiveChallengeState {
  open: boolean;
  code: AdaptiveChallengeUiCode;
  reason: string | null;
}

type ChallengeListener = (state: AdaptiveChallengeState) => void;

const listeners = new Set<ChallengeListener>();

let currentState: AdaptiveChallengeState = {
  open: false,
  code: "CHALLENGE_REQUIRED",
  reason: null,
};

let activeChallengePromise: Promise<boolean> | null = null;
let resolveActiveChallenge: ((verified: boolean) => void) | null = null;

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
): code is AdaptiveChallengeUiCode {
  return code === "CHALLENGE_REQUIRED" || code === "STEP_UP_REQUIRED";
}

export function extractAdaptiveChallengeFromError(error: unknown): {
  code: AdaptiveChallengeUiCode;
  message: string;
} | null {
  if (!(error instanceof Error)) return null;
  const match = error.message.match(
    /^(CHALLENGE_REQUIRED|STEP_UP_REQUIRED):\s*(.*)$/,
  );
  if (!match) return null;
  return {
    code: match[1] as AdaptiveChallengeUiCode,
    message:
      match[2]?.trim() || "Verificação de segurança necessária para continuar.",
  };
}

export function getAdaptiveChallengeState(): AdaptiveChallengeState {
  return currentState;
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
 * Abre o modal de desafio adaptativo (single-flight: chamadas simultâneas
 * aguardam o mesmo desafio em aberto).
 */
export function requestAdaptiveTrustChallenge(options?: {
  code?: AdaptiveChallengeUiCode;
  reason?: string | null;
}): Promise<boolean> {
  if (typeof window === "undefined") {
    return Promise.resolve(false);
  }

  if (activeChallengePromise) {
    return activeChallengePromise;
  }

  currentState = {
    open: true,
    code: options?.code ?? "CHALLENGE_REQUIRED",
    reason: options?.reason ?? null,
  };

  activeChallengePromise = new Promise<boolean>((resolve) => {
    resolveActiveChallenge = resolve;
  });

  notifyListeners();
  return activeChallengePromise;
}

export function settleAdaptiveTrustChallenge(verified: boolean): void {
  const resolver = resolveActiveChallenge;
  resolveActiveChallenge = null;
  activeChallengePromise = null;
  currentState = {
    open: false,
    code: "CHALLENGE_REQUIRED",
    reason: null,
  };
  notifyListeners();
  if (resolver) {
    resolver(verified);
  }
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
