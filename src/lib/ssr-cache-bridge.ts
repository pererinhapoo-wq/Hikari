import { createIsomorphicFn } from "@tanstack/react-start";

/**
 * Ponte isomórfica segura para marcar cabeçalhos SSR privados dentro de loaders
 * sem incluir módulos server-only no bundle do navegador.
 */
export const markSsrPrivateOnServer = createIsomorphicFn()
  .client(() => undefined)
  .server(async () => {
    const { markCurrentSsrResponsePrivate } = await import(
      "./ssr-cache-headers.server"
    );
    markCurrentSsrResponsePrivate();
  });

export const markSsrRootAnonymousOnServer = createIsomorphicFn()
  .client(() => undefined)
  .server(async () => {
    const { markCurrentSsrRootAnonymous } = await import(
      "./ssr-cache-headers.server"
    );
    markCurrentSsrRootAnonymous();
  });

export const markSsrAnimeAnonymousOnServer = createIsomorphicFn()
  .client(() => undefined)
  .server(async () => {
    const { markCurrentSsrAnimeAnonymous } = await import(
      "./ssr-cache-headers.server"
    );
    markCurrentSsrAnimeAnonymous();
  });
