import { useEffect } from "react";

/**
 * =========================================================
 * GERENCIADOR CENTRALIZADO DE SCROLL LOCK (HIKARI)
 * =========================================================
 * - Singleton com contagem de referências por Token/Set
 * - Técnica "position: fixed" no body (padrão ouro para iOS Safari)
 * - Captura e restauração exata de window.scrollY
 * - Compensação dinâmica da largura da barra de rolagem (evita layout shift no desktop)
 * - Restauração segura dos estilos inline originais
 * - Bloqueio sincronizado para transições globais de navegação sem salto visual
 * - Compatível com SSR, React StrictMode e modais simultâneos
 */

interface SavedDocumentStyles {
  bodyPosition: string;
  bodyTop: string;
  bodyLeft: string;
  bodyRight: string;
  bodyWidth: string;
  bodyOverflow: string;
  bodyPaddingRight: string;
  htmlOverflow: string;
  htmlScrollBehavior: string;
}

// Estado singleton
const activeLocks = new Set<symbol>();
let savedScrollY = 0;
let savedStyles: SavedDocumentStyles | null = null;
let pendingModalRestoreRaf1: number | null = null;
let pendingModalRestoreRaf2: number | null = null;

function cancelPendingModalRestoreRafs(): void {
  if (typeof window === "undefined") return;
  if (pendingModalRestoreRaf1 !== null) {
    window.cancelAnimationFrame(pendingModalRestoreRaf1);
    pendingModalRestoreRaf1 = null;
  }
  if (pendingModalRestoreRaf2 !== null) {
    window.cancelAnimationFrame(pendingModalRestoreRaf2);
    pendingModalRestoreRaf2 = null;
  }
}

export type NavigationScrollLockPhase =
  | "idle"
  | "exiting"
  | "covering"
  | "revealing";

interface BaselineDocElStyles {
  overflowY: string;
  overflowX: string;
  overscrollBehavior: string;
  touchAction: string;
  scrollBehavior: string;
  paddingRight: string;
}

const activeDropdownLocks = new Set<symbol>();
let baselineDocElStyles: BaselineDocElStyles | null = null;
let appliedDocElScrollbarPadding = false;

let navLockPhase: NavigationScrollLockPhase = "idle";
let navLockedScrollX = 0;
let navLockedScrollY = 0;
let navListenersCleanup: (() => void) | null = null;

let savedDropdownBodyStyles: {
  bodyOverscrollBehavior: string;
  bodyTouchAction: string;
  bodyPaddingRight: string;
} | null = null;
let dropdownListenersCleanup: (() => void) | null = null;

const DROPDOWN_SCROLL_KEYS = new Set([
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "PageUp",
  "PageDown",
  "Home",
  "End",
  " ",
  "Spacebar",
]);

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return (target as HTMLElement).isContentEditable;
}

function isButtonLikeElement(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(target.closest("button, [role='button']"));
}

function hasActiveDocElLock(): boolean {
  return activeDropdownLocks.size > 0 || navLockPhase !== "idle";
}

function ensureDocElLocked(compensateOnDocEl: boolean): void {
  if (typeof window === "undefined" || typeof document === "undefined") return;
  const docEl = document.documentElement;

  if (!baselineDocElStyles) {
    baselineDocElStyles = {
      overflowY: docEl.style.overflowY,
      overflowX: docEl.style.overflowX,
      overscrollBehavior: docEl.style.overscrollBehavior,
      touchAction: docEl.style.touchAction,
      scrollBehavior: docEl.style.scrollBehavior,
      paddingRight: docEl.style.paddingRight,
    };
  }

  const scrollbarWidth = window.innerWidth - docEl.clientWidth;

  docEl.style.overflowY = "hidden";
  docEl.style.overflowX = "clip";
  docEl.style.overscrollBehavior = "none";
  docEl.style.touchAction = "none";
  docEl.style.scrollBehavior = "auto";

  if (compensateOnDocEl && !appliedDocElScrollbarPadding && scrollbarWidth > 0) {
    const currentPaddingRight =
      Number.parseFloat(window.getComputedStyle(docEl).paddingRight) || 0;
    docEl.style.paddingRight = `${currentPaddingRight + scrollbarWidth}px`;
    appliedDocElScrollbarPadding = true;
  }
}

function restoreDocElIfUnused(): void {
  if (typeof document === "undefined") return;
  if (hasActiveDocElLock()) return;
  if (!baselineDocElStyles) return;

  const docEl = document.documentElement;
  const stylesToRestore = baselineDocElStyles;
  baselineDocElStyles = null;
  appliedDocElScrollbarPadding = false;

  docEl.style.overflowY = stylesToRestore.overflowY;
  docEl.style.overflowX = stylesToRestore.overflowX;
  docEl.style.overscrollBehavior = stylesToRestore.overscrollBehavior;
  docEl.style.touchAction = stylesToRestore.touchAction;
  docEl.style.scrollBehavior = stylesToRestore.scrollBehavior;
  docEl.style.paddingRight = stylesToRestore.paddingRight;
}

/**
 * Adquire um bloqueio de rolagem.
 * Retorna uma função de liberação idempotente associada a este bloqueio específico.
 */
export function acquireScrollLock(): () => void {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return () => {};
  }

  cancelPendingModalRestoreRafs();

  const lockId = Symbol("hikari-scroll-lock");

  // Se este é o primeiro bloqueio ativo, trava a rolagem da página
  if (activeLocks.size === 0) {
    const docEl = document.documentElement;
    const body = document.body;

    // 1. Captura a posição exata de rolagem antes de qualquer alteração
    const currentScrollY =
      window.scrollY || window.pageYOffset || docEl.scrollTop || body.scrollTop || 0;
    savedScrollY = currentScrollY;

    // 2. Calcula a largura da barra de rolagem no desktop para evitar salto visual
    const scrollbarWidth = window.innerWidth - docEl.clientWidth;

    // 3. Salva os estilos inline originais
    savedStyles = {
      bodyPosition: body.style.position,
      bodyTop: body.style.top,
      bodyLeft: body.style.left,
      bodyRight: body.style.right,
      bodyWidth: body.style.width,
      bodyOverflow: body.style.overflow,
      bodyPaddingRight: body.style.paddingRight,
      htmlOverflow: docEl.style.overflow,
      htmlScrollBehavior: docEl.style.scrollBehavior,
    };

    // 4. Desabilita temporariamente smooth scrolling para restaurações instantâneas
    docEl.style.scrollBehavior = "auto";

    // 5. Aplica a técnica position: fixed compatível com iOS Safari e navegadores desktop
    body.style.position = "fixed";
    body.style.top = `-${currentScrollY}px`;
    body.style.left = "0";
    body.style.right = "0";
    body.style.width = "100%";
    body.style.overflow = "hidden";

    // Compensação da barra de rolagem apenas se houver scrollbar visível no momento
    if (scrollbarWidth > 0) {
      body.style.paddingRight = `${scrollbarWidth}px`;
    }
  }

  activeLocks.add(lockId);

  // Função de liberação segura e idempotente para este lockId
  let released = false;
  return () => {
    if (released) return;
    released = true;

    if (!activeLocks.has(lockId)) {
      return;
    }

    activeLocks.delete(lockId);

    // Quando todos os modais forem fechados, restaura a página
    if (activeLocks.size === 0 && savedStyles) {
      const docEl = document.documentElement;
      const body = document.body;
      const targetScroll = savedScrollY;
      const stylesToRestore = savedStyles;

      // Limpa os estados salvos antes de restaurar o DOM
      savedStyles = null;
      savedScrollY = 0;

      // 1. Restaura os estilos inline originais do body e html antes de mover o scroll
      body.style.position = stylesToRestore.bodyPosition;
      body.style.top = stylesToRestore.bodyTop;
      body.style.left = stylesToRestore.bodyLeft;
      body.style.right = stylesToRestore.bodyRight;
      body.style.width = stylesToRestore.bodyWidth;
      body.style.overflow = stylesToRestore.bodyOverflow;
      body.style.paddingRight = stylesToRestore.bodyPaddingRight;

      if (navLockPhase === "idle") {
        if (!hasActiveDocElLock()) {
          docEl.style.overflow = stylesToRestore.htmlOverflow;
          docEl.style.scrollBehavior = stylesToRestore.htmlScrollBehavior;
        }
      } else {
        // Se uma transição global acabou de iniciar (ex: clique em resultado na Busca),
        // mantém o bloqueio de transição no html e preserva a compensação de scrollbar sem salto horizontal.
        ensureDocElLocked(activeDropdownLocks.size === 0);
        if (navLockPhase === "exiting") {
          window.scrollTo({
            top: targetScroll,
            left: 0,
            behavior: "instant",
          });
          navLockedScrollX = window.scrollX || window.pageXOffset || docEl.scrollLeft || 0;
          navLockedScrollY = window.scrollY || window.pageYOffset || docEl.scrollTop || 0;
        }
        return;
      }

      // 2. Restaura imediatamente a posição de rolagem original sem animação
      window.scrollTo({
        top: targetScroll,
        left: 0,
        behavior: "instant",
      });

      // 3. Reforço duplo em rAF para garantir estabilidade em mobile e desktop durante o reflow do DOM
      cancelPendingModalRestoreRafs();
      pendingModalRestoreRaf1 = requestAnimationFrame(() => {
        pendingModalRestoreRaf1 = null;
        if (navLockPhase !== "idle") return;
        window.scrollTo({
          top: targetScroll,
          left: 0,
          behavior: "instant",
        });
        pendingModalRestoreRaf2 = requestAnimationFrame(() => {
          pendingModalRestoreRaf2 = null;
          if (navLockPhase !== "idle") return;
          window.scrollTo({
            top: targetScroll,
            left: 0,
            behavior: "instant",
          });
        });
      });
    }
  };
}

/**
 * Adquire um bloqueio de rolagem específico para menus contextuais/dropdowns fixos.
 * Mantém window.scrollY intacto (sem position: fixed no body) e bloqueia
 * rolagem por toque (Android/iOS), wheel/trackpad e teclas de rolagem.
 */
export function acquireDropdownScrollLock(): () => void {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return () => {};
  }

  const lockId = Symbol("hikari-dropdown-scroll-lock");

  if (activeDropdownLocks.size === 0) {
    const docEl = document.documentElement;
    const body = document.body;

    const lockedScrollX = window.scrollX || window.pageXOffset || docEl.scrollLeft || 0;
    const lockedScrollY = window.scrollY || window.pageYOffset || docEl.scrollTop || 0;
    const scrollbarWidth = window.innerWidth - docEl.clientWidth;

    savedDropdownBodyStyles = {
      bodyOverscrollBehavior: body.style.overscrollBehavior,
      bodyTouchAction: body.style.touchAction,
      bodyPaddingRight: body.style.paddingRight,
    };

    // Apenas html recebe overflow: hidden; manter body com overflow original evita que
    // body vire um scroll container independente e desloque <header class="sticky top-0">.
    ensureDocElLocked(false);
    body.style.overscrollBehavior = "none";
    body.style.touchAction = "none";

    if (scrollbarWidth > 0) {
      const currentPaddingRight = Number.parseFloat(window.getComputedStyle(body).paddingRight) || 0;
      body.style.paddingRight = `${currentPaddingRight + scrollbarWidth}px`;
    }

    const handleWheel = (event: WheelEvent) => {
      if (event.cancelable) {
        event.preventDefault();
      }
    };

    const handleTouchMove = (event: TouchEvent) => {
      if (event.cancelable) {
        event.preventDefault();
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (!DROPDOWN_SCROLL_KEYS.has(event.key)) return;
      if (isEditableElement(event.target)) return;
      if ((event.key === " " || event.key === "Spacebar") && isButtonLikeElement(event.target)) {
        return;
      }
      if (event.cancelable) {
        event.preventDefault();
      }
    };

    const handleScroll = () => {
      if (navLockPhase !== "idle") return;
      if (window.scrollY !== lockedScrollY || window.scrollX !== lockedScrollX) {
        window.scrollTo({
          top: lockedScrollY,
          left: lockedScrollX,
          behavior: "instant",
        });
      }
    };

    document.addEventListener("touchmove", handleTouchMove, { passive: false, capture: true });
    window.addEventListener("wheel", handleWheel, { passive: false, capture: true });
    window.addEventListener("keydown", handleKeyDown, { capture: true });
    window.addEventListener("scroll", handleScroll, { passive: true });

    dropdownListenersCleanup = () => {
      document.removeEventListener("touchmove", handleTouchMove, { capture: true });
      window.removeEventListener("wheel", handleWheel, { capture: true });
      window.removeEventListener("keydown", handleKeyDown, { capture: true });
      window.removeEventListener("scroll", handleScroll);
    };
  }

  activeDropdownLocks.add(lockId);

  let released = false;
  return () => {
    if (released) return;
    released = true;

    if (!activeDropdownLocks.has(lockId)) {
      return;
    }

    activeDropdownLocks.delete(lockId);

    if (activeDropdownLocks.size === 0) {
      dropdownListenersCleanup?.();
      dropdownListenersCleanup = null;

      if (savedDropdownBodyStyles) {
        const body = document.body;
        const stylesToRestore = savedDropdownBodyStyles;
        savedDropdownBodyStyles = null;

        body.style.overscrollBehavior = stylesToRestore.bodyOverscrollBehavior;
        body.style.touchAction = stylesToRestore.bodyTouchAction;
        body.style.paddingRight = stylesToRestore.bodyPaddingRight;
      }

      if (navLockPhase !== "idle") {
        // Transição de página assumiu a trava; garante compensação de scrollbar no docEl
        ensureDocElLocked(true);
      } else {
        restoreDocElIfUnused();
      }
    }
  };
}

/**
 * Congela rolagem, gestos de toque, zoom por gesto e teclas de rolagem
 * durante a transição global de navegação, sem alterar o layout da página
 * nem sobrescrever a restauração de scroll da nova rota ao finalizar.
 */
export function syncNavigationScrollLock(phase: NavigationScrollLockPhase): void {
  if (typeof window === "undefined" || typeof document === "undefined") {
    navLockPhase = phase;
    return;
  }

  const prevPhase = navLockPhase;
  navLockPhase = phase;

  if (phase === "idle") {
    navListenersCleanup?.();
    navListenersCleanup = null;
    navLockedScrollX = 0;
    navLockedScrollY = 0;
    restoreDocElIfUnused();
    return;
  }

  cancelPendingModalRestoreRafs();

  const docEl = document.documentElement;
  const currentScrollX = window.scrollX || window.pageXOffset || docEl.scrollLeft || 0;
  const currentScrollY = window.scrollY || window.pageYOffset || docEl.scrollTop || 0;

  if (prevPhase === "idle" || prevPhase === "covering") {
    navLockedScrollX = currentScrollX;
    navLockedScrollY = currentScrollY;
  }

  ensureDocElLocked(activeLocks.size === 0 && activeDropdownLocks.size === 0);

  if (!navListenersCleanup) {
    const handleWheel = (event: WheelEvent) => {
      if (event.cancelable) {
        event.preventDefault();
      }
    };

    const handleTouchMove = (event: TouchEvent) => {
      if (event.cancelable) {
        event.preventDefault();
      }
    };

    const handleGesture = (event: Event) => {
      if (event.cancelable) {
        event.preventDefault();
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (!DROPDOWN_SCROLL_KEYS.has(event.key)) return;
      if (event.cancelable) {
        event.preventDefault();
      }
    };

    const handleScroll = () => {
      const nextX = window.scrollX || window.pageXOffset || docEl.scrollLeft || 0;
      const nextY = window.scrollY || window.pageYOffset || docEl.scrollTop || 0;

      // Durante "covering", permite a restauração programática de scroll do TanStack Router
      if (navLockPhase === "covering") {
        navLockedScrollX = nextX;
        navLockedScrollY = nextY;
        return;
      }

      if (navLockPhase === "exiting" || navLockPhase === "revealing") {
        if (nextY !== navLockedScrollY || nextX !== navLockedScrollX) {
          window.scrollTo({
            top: navLockedScrollY,
            left: navLockedScrollX,
            behavior: "instant",
          });
        }
      }
    };

    document.addEventListener("touchmove", handleTouchMove, { passive: false, capture: true });
    document.addEventListener("gesturestart", handleGesture, { passive: false, capture: true });
    document.addEventListener("gesturechange", handleGesture, { passive: false, capture: true });
    window.addEventListener("wheel", handleWheel, { passive: false, capture: true });
    window.addEventListener("keydown", handleKeyDown, { capture: true });
    window.addEventListener("scroll", handleScroll, { passive: true });

    navListenersCleanup = () => {
      document.removeEventListener("touchmove", handleTouchMove, { capture: true });
      document.removeEventListener("gesturestart", handleGesture, { capture: true });
      document.removeEventListener("gesturechange", handleGesture, { capture: true });
      window.removeEventListener("wheel", handleWheel, { capture: true });
      window.removeEventListener("keydown", handleKeyDown, { capture: true });
      window.removeEventListener("scroll", handleScroll);
    };
  }
}

export function getNavigationScrollLockPhase(): NavigationScrollLockPhase {
  return navLockPhase;
}

export function isNavigationScrollLocked(): boolean {
  return navLockPhase !== "idle";
}

/**
 * Retorna o número de bloqueios atualmente ativos.
 */
export function getActiveScrollLockCount(): number {
  return activeLocks.size + activeDropdownLocks.size + (navLockPhase !== "idle" ? 1 : 0);
}

/**
 * Retorna true se a rolagem estiver atualmente travada por algum modal, dropdown ou transição.
 */
export function isScrollLocked(): boolean {
  return activeLocks.size > 0 || activeDropdownLocks.size > 0 || navLockPhase !== "idle";
}

/**
 * Hook React para gerenciar o bloqueio de rolagem de um modal/drawer.
 * - Adquire o lock quando `isOpen` for true.
 * - Libera o lock no cleanup ou quando `isOpen` for false.
 * - Suporta React StrictMode, desmontagens seguras e múltiplos modais.
 */
export function useScrollLock(isOpen: boolean = true): void {
  useEffect(() => {
    if (!isOpen || typeof window === "undefined") {
      return;
    }

    const release = acquireScrollLock();
    return () => {
      release();
    };
  }, [isOpen]);
}

/**
 * Hook React para bloquear a rolagem de fundo enquanto um menu dropdown estiver aberto.
 */
export function useDropdownScrollLock(isOpen: boolean = false): void {
  useEffect(() => {
    if (!isOpen || typeof window === "undefined") {
      return;
    }

    const release = acquireDropdownScrollLock();
    return () => {
      release();
    };
  }, [isOpen]);
}
