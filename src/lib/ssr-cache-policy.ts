/**
 * Política pura de segurança para cache SSR no Hikari Principal.
 *
 * Responsável por:
 * 1. Detectar credenciais potenciais na requisição (cookies Better Auth / Grok Gate,
 *    Authorization Bearer, x-grok-identity) sem assumir que o cookie é válido.
 * 2. Garantir política fail-closed (`private, no-store` em Cache-Control e CDN-Cache-Control)
 *    para qualquer requisição autenticada, com credenciais inválidas/expiradas,
 *    com Set-Cookie, com falha de sessão/banco, ou fora das rotas públicas auditadas.
 * 3. Inspecionar o HTML SSR de rotas candidatas a cache público para impedir que
 *    qualquer estado privado (`sessionUser`, `initialUserStatus`, `primaryEmail`,
 *    `isAdmin`, favoritos, progresso) chegue ao cache compartilhado da borda/CDN.
 */

export const PRIVATE_NO_STORE_CACHE_CONTROL = "private, no-store";
export const PUBLIC_ANIME_CACHE_CONTROL =
  "public, s-maxage=60, stale-while-revalidate=300, stale-if-error=86400";
export const PUBLIC_PAGE_CACHE_CONTROL =
  "public, s-maxage=300, stale-while-revalidate=900, stale-if-error=86400";

export const HIKARI_SSR_PRIVATE_HEADER = "x-hikari-ssr-private";
export const HIKARI_SSR_ANON_ROOT_HEADER = "x-hikari-ssr-anon-root";
export const HIKARI_SSR_ANON_ANIME_HEADER = "x-hikari-ssr-anon-anime";

export const MAX_HTML_SCAN_BYTES = 2 * 1024 * 1024; // 2 MiB

const NON_AUTH_UI_COOKIE_NAMES = new Set([
  "hikari-theme",
  "hikari_theme",
]);

/**
 * O cookie `__Host-hikari_trust` carrega apenas prova stateless anônima de navegador
 * (v, kid, jti, iat, exp, ciat, lvl, uah) — sem PII, sem userId e sem alterar HTML SSR.
 * Portanto, sua presença no Cookie header não desativa o cache público CDN de páginas
 * anônimas, enquanto `Set-Cookie`, `Vary: Accept-Encoding` e qualquer credencial real/falsa
 * continuam impondo `private, no-store`.
 */
const NON_AUTH_TRUST_COOKIE_NAMES = new Set(["__host-hikari_trust"]);

const EXACT_AUTH_COOKIE_NAMES = new Set([
  "__host-grok-auth.session_token",
  "__host-grok-auth.session_data",
  "__host-grok-auth.account_data",
  "__host-grok-auth.dont_remember",
  "__host-grok_gate_session",
  "session_token",
  "session_data",
  "account_data",
  "dont_remember",
  "session",
  "sessionid",
  "session_id",
  "auth_token",
  "access_token",
  "refresh_token",
  "sid",
  "connect.sid",
]);

const AUTH_COOKIE_PREFIXES = [
  "__host-grok-auth.",
  "__secure-grok-auth.",
  "grok-auth.",
  "__host-grok_gate",
  "better-auth.",
  "__secure-better-auth.",
  "__host-better-auth.",
  "session_",
  "auth_",
];

const AUTH_COOKIE_SUFFIXES = [
  ".session_token",
  ".session_data",
  ".account_data",
  ".dont_remember",
];

export function isPotentialAuthCookieName(rawName: string): boolean {
  const name = rawName.trim().toLowerCase();
  if (
    !name ||
    NON_AUTH_UI_COOKIE_NAMES.has(name) ||
    NON_AUTH_TRUST_COOKIE_NAMES.has(name)
  ) {
    return false;
  }
  if (EXACT_AUTH_COOKIE_NAMES.has(name)) {
    return true;
  }
  if (AUTH_COOKIE_PREFIXES.some((prefix) => name.startsWith(prefix))) {
    return true;
  }
  if (AUTH_COOKIE_SUFFIXES.some((suffix) => name.endsWith(suffix))) {
    return true;
  }
  return false;
}

/**
 * Diferencia ausência de credenciais vs presença de credenciais potencialmente válidas
 * (cookies de sessão do Better Auth / Grok Gate, Authorization Bearer, x-grok-identity).
 * Não trata presença de credencial como sessão válida — apenas impede cache compartilhado.
 */
export function hasPotentialAuthCredentials(headers: Headers): boolean {
  const authorization = headers.get("authorization");
  if (authorization && authorization.trim().length > 0) {
    return true;
  }

  const gateIdentity = headers.get("x-grok-identity");
  if (gateIdentity && gateIdentity.trim().length > 0) {
    return true;
  }

  const cookieHeader = headers.get("cookie");
  if (!cookieHeader || cookieHeader.trim().length === 0) {
    return false;
  }

  const pairs = cookieHeader.split(";");
  for (const pair of pairs) {
    const trimmed = pair.trim();
    if (!trimmed) continue;
    const eqIndex = trimmed.indexOf("=");
    const cookieName = eqIndex === -1 ? trimmed : trimmed.slice(0, eqIndex);
    if (isPotentialAuthCookieName(cookieName)) {
      return true;
    }
  }

  return false;
}

const COMPACT_JWT_REGEX =
  /^[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$/;
const PLAUSIBLE_BEARER_REGEX = /^[A-Za-z0-9._~+/=%-]{16,}$/;
const PLAUSIBLE_SIGNED_SESSION_REGEX =
  /^[A-Za-z0-9_-]{12,}\.[A-Za-z0-9%+/=_-]{20,}$/;

/**
 * Pré-validação sintática barata (zero I/O e zero criptografia) antes de acionar
 * Better Auth / Neon. Rejeita lixo óbvio como `session_token=foo` ou `Bearer abc`,
 * sem jamais alterar `hasPotentialAuthCredentials()` (que continua forçando `private, no-store`)
 * e sem permitir bypass de autenticação (toda credencial plausível ainda passa pelo Better Auth).
 */
export function hasPlausibleHikariAuthCredential(headers: Headers): boolean {
  const gateIdentity = headers.get("x-grok-identity")?.trim();
  if (gateIdentity && COMPACT_JWT_REGEX.test(gateIdentity)) {
    return true;
  }

  const authorization = headers.get("authorization")?.trim();
  if (authorization) {
    const match = authorization.match(/^bearer\s+(\S+)$/i);
    if (match?.[1] && PLAUSIBLE_BEARER_REGEX.test(match[1])) {
      return true;
    }
  }

  const cookieHeader = headers.get("cookie");
  if (!cookieHeader || cookieHeader.trim().length === 0) {
    return false;
  }

  const pairs = cookieHeader.split(";");
  for (const pair of pairs) {
    const trimmed = pair.trim();
    if (!trimmed) continue;
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex <= 0) continue;
    const name = trimmed.slice(0, eqIndex).trim().toLowerCase();
    const rawValue = trimmed.slice(eqIndex + 1).trim();
    if (!rawValue || /\s/.test(rawValue)) continue;

    if (
      name === "__host-grok-auth.session_token" ||
      name === "better-auth.session_token" ||
      name === "__secure-better-auth.session_token"
    ) {
      let decoded: string;
      try {
        decoded = decodeURIComponent(rawValue);
      } catch {
        decoded = rawValue;
      }
      if (PLAUSIBLE_SIGNED_SESSION_REGEX.test(decoded)) {
        return true;
      }
    }

    if (
      name === "__host-grok-auth.session_data" ||
      name.startsWith("__host-grok-auth.session_data.") ||
      name === "better-auth.session_data" ||
      name.startsWith("better-auth.session_data.")
    ) {
      if (rawValue.length >= 20) {
        return true;
      }
    }
  }

  return false;
}

export function hasSetCookieHeader(headers: Headers): boolean {
  const maybeGetSetCookie = (
    headers as Headers & { getSetCookie?: () => string[] }
  ).getSetCookie;
  if (typeof maybeGetSetCookie === "function") {
    const cookies = maybeGetSetCookie.call(headers);
    if (Array.isArray(cookies) && cookies.length > 0) {
      return true;
    }
  }
  return headers.has("set-cookie");
}

export function hasNonPublicCacheDirective(value: string | null): boolean {
  if (!value) return false;
  const normalized = value.toLowerCase();
  return (
    normalized.includes("private") ||
    normalized.includes("no-store") ||
    normalized.includes("no-cache") ||
    /(?:^|[,\s])s-maxage=0(?=$|[,\s])/.test(normalized) ||
    /(?:^|[,\s])max-age=0(?=$|[,\s])/.test(normalized)
  );
}

export function isMediaOrEmbedRoute(pathname: string): boolean {
  return (
    pathname === "/api/hls" ||
    pathname.startsWith("/api/hls/") ||
    pathname === "/api/video-proxy" ||
    pathname.startsWith("/api/video-proxy/")
  );
}

export function isStaticAssetPath(pathname: string): boolean {
  if (
    pathname.startsWith("/assets/") ||
    pathname.startsWith("/__grok/") ||
    pathname.startsWith("/sitemap") ||
    pathname === "/robots.txt" ||
    pathname.startsWith("/favicon.")
  ) {
    return true;
  }

  return /\.(?:js|mjs|cjs|css|map|woff2?|ttf|eot|otf|svg|png|webp|jpe?g|gif|ico|avif|webmanifest|xml|txt)$/i.test(
    pathname,
  );
}

export function isAlwaysPrivateRoute(pathname: string): boolean {
  return (
    pathname.startsWith("/admin") ||
    pathname.startsWith("/login") ||
    pathname.startsWith("/account") ||
    pathname.startsWith("/my-list") ||
    pathname.startsWith("/notifications") ||
    pathname.startsWith("/profile") ||
    pathname.startsWith("/settings") ||
    pathname.startsWith("/_serverFn") ||
    pathname.startsWith("/api/") ||
    pathname.startsWith("/watch") ||
    pathname.startsWith("/diagnostic") ||
    pathname.startsWith("/adult") ||
    pathname.includes("progresso") ||
    pathname.includes("favoritos") ||
    pathname.includes("sessao") ||
    pathname.includes("session")
  );
}

export function getPublicSsrCachePolicy(pathname: string): string | null {
  if (isAlwaysPrivateRoute(pathname)) {
    return null;
  }

  if (pathname.startsWith("/anime/")) {
    return PUBLIC_ANIME_CACHE_CONTROL;
  }

  if (
    pathname === "/" ||
    pathname.startsWith("/browse") ||
    pathname.startsWith("/search") ||
    pathname === "/calendar" ||
    pathname === "/episodes" ||
    pathname.startsWith("/news")
  ) {
    return PUBLIC_PAGE_CACHE_CONTROL;
  }

  return null;
}

/**
 * Exige confirmação explícita de resolução anônima nos cabeçalhos internos da
 * resposta (nunca da requisição) antes de liberar cache público em rotas SSR.
 * - Todas as rotas SSR públicas exigem `x-hikari-ssr-anon-root: 1` (emitido por `__root.tsx`).
 * - `/anime/*` exige adicionalmente `x-hikari-ssr-anon-anime: 1` (emitido por `anime.$id.tsx`).
 */
export function hasRequiredAnonymousSsrMarkers(
  pathname: string,
  responseHeaders: Headers,
): boolean {
  if (responseHeaders.get(HIKARI_SSR_PRIVATE_HEADER) === "1") {
    return false;
  }

  if (responseHeaders.get(HIKARI_SSR_ANON_ROOT_HEADER) !== "1") {
    return false;
  }

  if (pathname.startsWith("/anime/")) {
    return responseHeaders.get(HIKARI_SSR_ANON_ANIME_HEADER) === "1";
  }

  return true;
}

const PRIVATE_SSR_PAYLOAD_PATTERNS: readonly RegExp[] = [
  // Objeto sessionUser não nulo em seroval ($R[n]={...}, $R[n] por referência) ou JSON ("sessionUser":{...})
  /(?:^|[,{]\s*)["']?sessionUser["']?\s*:\s*(?!null\b|undefined\b|void\s+0\b)(?:\$R\[\d+\](?:\s*=\s*\{)?|\{)/,
  // Objeto initialUserStatus não nulo em seroval ou JSON
  /(?:^|[,{]\s*)["']?initialUserStatus["']?\s*:\s*(?!null\b|undefined\b|void\s+0\b)(?:\$R\[\d+\](?:\s*=\s*\{)?|\{)/,
  // E-mail pessoal serializado em AppUser
  /(?:^|[,{]\s*)["']?primaryEmail["']?\s*:\s*["'][^"']+["']/,
  // Flag administrativa positiva em seroval (!0) ou JSON (true)
  /(?:^|[,{]\s*)["']?isAdmin["']?\s*:\s*(?:true|!0)(?=[,}\s;)]|$)/,
  // Nick privado de perfil dentro de AppUser serializado
  /(?:^|[,{]\s*)["']?profileNick["']?\s*:\s*["'][^"']+["']/,
  // Campo exclusivo de AppUser autenticado / dev fallback
  /(?:^|[,{]\s*)["']?isDevFallback["']?\s*:\s*(?:true|false|!0|!1)(?=[,}\s;)]|$)/,
  // Listas/estados privados de acompanhamento, continuar assistindo e favoritos no SSR da página de anime
  /(?:^|[,{]\s*)["']?watchedEpisodeIds["']?\s*:\s*(?:\$R\[\d+\](?:\s*=\s*\[)?|\[)/,
  /(?:^|[,{]\s*)["']?favoriteEntities["']?\s*:\s*(?:\$R\[\d+\](?:\s*=\s*\[)?|\[)/,
  /(?:^|[,{]\s*)["']?favFavoriteId["']?\s*:\s*["'][^"']+["']/,
  /(?:^|[,{]\s*)["']?continueEpisode["']?\s*:\s*(?!null\b|undefined\b|void\s+0\b)(?:\$R\[\d+\](?:\s*=\s*\{)?|\{)/,
  // Tracking do usuário: exige forma compatível com UserAnimeTracking ou referência $R[n] (evita falsos positivos em sinopses)
  /(?:^|[,{]\s*)["']?tracking["']?\s*:\s*(?:\$R\[\d+\](?:\s*=\s*\{[^}]{0,500}(?:["']?status["']?|["']?episodesWatched["']?|["']?animeId["']?)\s*:)?(?=[,}\s;)]|$)|\{[^}]{0,500}(?:["']?status["']?|["']?episodesWatched["']?|["']?animeId["']?)\s*:)/,
  // Identificador de visualizador autenticado (ex.: bundle de perfil)
  /(?:^|[,{]\s*)["']?viewerUserId["']?\s*:\s*["'][^"']+["']/,
  // Sessão administrativa serializada
  /(?:^|[,{]\s*)["']?adminSession["']?\s*:\s*(?!null\b|undefined\b|void\s+0\b)(?:\$R\[\d+\](?:\s*=\s*\{)?|\{)/,
];

/**
 * Camada complementar (defesa em profundidade) que inspeciona o HTML SSR
 * desidratado (inclusive payloads Seroval e referências `$R[n]`) para detectar
 * vestígios de sessão, usuário, administrador, favoritos ou acompanhamento.
 *
 * IMPORTANTE: Esta inspeção NÃO é a proteção principal de isolamento — a
 * proteção primária é garantida por detecção de credenciais, marcadores
 * internos obrigatórios de resolução anônima, sinalização fail-closed e
 * bloqueio de `Set-Cookie`/rotas privadas.
 */
export function containsPrivateSsrPayload(html: string): boolean {
  if (!html) return false;
  return PRIVATE_SSR_PAYLOAD_PATTERNS.some((pattern) => pattern.test(html));
}

export function stripInternalSsrHeaders(headers: Headers): void {
  headers.delete(HIKARI_SSR_PRIVATE_HEADER);
  headers.delete(HIKARI_SSR_ANON_ROOT_HEADER);
  headers.delete(HIKARI_SSR_ANON_ANIME_HEADER);
}

export function applyPrivateNoStoreHeaders(headers: Headers): void {
  headers.set("Cache-Control", PRIVATE_NO_STORE_CACHE_CONTROL);
  headers.set("CDN-Cache-Control", PRIVATE_NO_STORE_CACHE_CONTROL);
  headers.set("Pragma", "no-cache");
  stripInternalSsrHeaders(headers);
}

export function hasPrivateResponseSignal(headers: Headers): boolean {
  if (headers.get(HIKARI_SSR_PRIVATE_HEADER) === "1") {
    return true;
  }
  if (hasSetCookieHeader(headers)) {
    return true;
  }
  if (hasNonPublicCacheDirective(headers.get("Cache-Control"))) {
    return true;
  }
  if (hasNonPublicCacheDirective(headers.get("CDN-Cache-Control"))) {
    return true;
  }
  return false;
}

async function readBodyWithinByteLimit(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<
  | { kind: "complete"; bytes: Uint8Array<ArrayBuffer> }
  | { kind: "exceeded"; stream: ReadableStream<Uint8Array> }
  | { kind: "error"; error: unknown; partialChunks: Uint8Array[] }
> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value || value.byteLength === 0) {
        continue;
      }
      totalBytes += value.byteLength;
      chunks.push(value);
      if (totalBytes > maxBytes) {
        const remainingStream = new ReadableStream<Uint8Array>({
          start(controller) {
            for (const chunk of chunks) {
              controller.enqueue(chunk);
            }
          },
          async pull(controller) {
            const next = await reader.read();
            if (next.done) {
              controller.close();
              return;
            }
            if (next.value) {
              controller.enqueue(next.value);
            }
          },
          async cancel(reason) {
            await reader.cancel(reason);
          },
        });
        return { kind: "exceeded", stream: remainingStream };
      }
    }

    const merged = new Uint8Array(new ArrayBuffer(totalBytes));
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { kind: "complete", bytes: merged };
  } catch (error) {
    try {
      await reader.cancel(error);
    } catch {
      // ignora erro ao cancelar reader após falha
    }
    return { kind: "error", error, partialChunks: chunks };
  }
}

/**
 * Avalia e aplica os cabeçalhos finais de cache para respostas GET, garantindo:
 * - Nunca cachear respostas autenticadas, com credenciais potenciais, Set-Cookie,
 *   sinal interno de SSR privado, ausência de marcadores obrigatórios de anonimato,
 *   status não-200 ou payload HTML com dados privados.
 * - Manter Vary: Accept-Encoding (nunca Vary: Cookie).
 * - Preservar Set-Cookie e diretivas privadas em qualquer rota (inclusive mídia).
 * - Permitir cache público de CDN apenas em páginas públicas comprovadamente anônimas.
 */
export async function enforceSsrResponseCacheControl(params: {
  pathname: string;
  requestHeaders: Headers;
  response: Response;
}): Promise<Response> {
  const { pathname, requestHeaders, response } = params;
  const headers = new Headers(response.headers);

  // Regra 4: Vary: Accept-Encoding mantido; nunca Vary: Cookie.
  headers.set("Vary", "Accept-Encoding");

  const hasCredentials = hasPotentialAuthCredentials(requestHeaders);
  const hasPrivateSignal = hasPrivateResponseSignal(headers);
  const contentType = (headers.get("content-type") ?? "").toLowerCase();
  const isHtmlResponse = contentType.includes("text/html");

  // 1. Qualquer sinal de resposta privada (Set-Cookie, diretiva private/no-store/no-cache,
  //    sinal interno de SSR privado) prevalece em TODAS as rotas, inclusive mídia.
  if (hasPrivateSignal) {
    applyPrivateNoStoreHeaders(headers);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  // 2. Rotas reais de proxy de mídia (/api/hls, /api/video-proxy) não-HTML e sem
  //    sinal privado preservam suas políticas de stream mesmo quando o navegador envia cookies.
  if (isMediaOrEmbedRoute(pathname) && !isHtmlResponse) {
    stripInternalSsrHeaders(headers);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  // 3. Se a requisição trouxe qualquer credencial potencial (cookie de sessão, Bearer, gate)
  //    -> sempre private, no-store.
  if (hasCredentials) {
    applyPrivateNoStoreHeaders(headers);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  // 4. Rotas estáticas não-HTML sem credenciais e sem HTML privado preservam suas regras de ativo.
  if (isStaticAssetPath(pathname) && !isHtmlResponse) {
    stripInternalSsrHeaders(headers);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  // 5. Rotas explicitamente privadas nunca podem receber cache público.
  if (isAlwaysPrivateRoute(pathname)) {
    // Preserva cabeçalhos públicos explícitos apenas em endpoints de API não-HTML sem credenciais
    // e sem sinais privados quando eles mesmos definem Cache-Control seguro.
    if (
      pathname.startsWith("/api/") &&
      !isHtmlResponse &&
      headers.has("Cache-Control")
    ) {
      stripInternalSsrHeaders(headers);
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }

    applyPrivateNoStoreHeaders(headers);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  // 6. Verifica se a rota é candidata a cache SSR público.
  const publicPolicy = getPublicSsrCachePolicy(pathname);
  if (!publicPolicy) {
    if (!headers.has("Cache-Control") || isHtmlResponse) {
      applyPrivateNoStoreHeaders(headers);
    } else {
      stripInternalSsrHeaders(headers);
    }
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  // 7. Somente respostas 200 OK com corpo HTML legível, marcadores explícitos de
  //    resolução anônima no servidor e payload livre de dados privados recebem
  //    cabeçalhos públicos de CDN. Qualquer outra condição cai para private, no-store.
  if (
    response.status !== 200 ||
    !isHtmlResponse ||
    !response.body ||
    !hasRequiredAnonymousSsrMarkers(pathname, headers)
  ) {
    applyPrivateNoStoreHeaders(headers);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  const readResult = await readBodyWithinByteLimit(
    response.body,
    MAX_HTML_SCAN_BYTES,
  );

  if (readResult.kind === "exceeded") {
    applyPrivateNoStoreHeaders(headers);
    return new Response(readResult.stream, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  if (readResult.kind === "error") {
    applyPrivateNoStoreHeaders(headers);
    headers.delete("content-length");
    const streamError =
      readResult.error instanceof Error
        ? readResult.error
        : new Error(String(readResult.error ?? "SSR stream read failed"));
    const partialChunks = readResult.partialChunks;
    let chunkIndex = 0;
    const erroredStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (chunkIndex < partialChunks.length) {
          controller.enqueue(partialChunks[chunkIndex++]);
          return;
        }
        controller.error(streamError);
      },
    });
    return new Response(erroredStream, {
      status: response.status >= 400 ? response.status : 500,
      statusText:
        response.status >= 400 ? response.statusText : "Internal Server Error",
      headers,
    });
  }

  const html = new TextDecoder().decode(readResult.bytes);
  if (containsPrivateSsrPayload(html)) {
    applyPrivateNoStoreHeaders(headers);
    headers.delete("content-length");
    return new Response(readResult.bytes, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  // Resposta HTML 200 anônima validada, com marcadores confirmados e livre de dados privados.
  stripInternalSsrHeaders(headers);
  headers.set("Cache-Control", publicPolicy);
  headers.set("CDN-Cache-Control", publicPolicy);
  headers.delete("Pragma");
  headers.delete("content-length");

  return new Response(readResult.bytes, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
