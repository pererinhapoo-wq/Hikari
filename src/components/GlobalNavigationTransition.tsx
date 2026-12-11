import type { NavigationTransitionPhase } from "@/lib/navigation-transition";
import { cn } from "@/lib/utils";

export function GlobalNavigationTransitionOverlay({
  phase,
}: {
  phase: NavigationTransitionPhase;
}) {
  const isActive = phase !== "idle";

  return (
    <div
      aria-hidden="true"
      data-hikari-nav-curtain={phase}
      className={cn(
        "hikari-nav-curtain fixed inset-0 z-[9990] select-none overflow-hidden bg-[#08070d]",
        isActive ? "pointer-events-auto" : "pointer-events-none",
      )}
    >
      {/* Barra horizontal animada de carregamento no topo durante toda a transição */}
      <div className="hikari-nav-top-loader pointer-events-none absolute inset-x-0 top-0 h-[3px] overflow-hidden bg-[#a855f7]/20">
        {isActive && <div className="hikari-nav-top-loader-bar h-full" />}
      </div>
      <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(ellipse_62%_30%_at_50%_0%,rgba(168,85,247,0.08),transparent_72%)]" />
    </div>
  );
}
