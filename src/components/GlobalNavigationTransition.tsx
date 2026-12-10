import type { NavigationTransitionPhase } from "@/lib/navigation-transition";
import { cn } from "@/lib/utils";

export function GlobalNavigationTransitionOverlay({
  phase,
}: {
  phase: NavigationTransitionPhase;
}) {
  const isCovered = phase === "exiting" || phase === "covering";

  return (
    <div
      aria-hidden="true"
      data-hikari-nav-curtain={phase}
      className={cn(
        "hikari-nav-curtain fixed inset-0 z-[9990] select-none bg-[#08070d]",
        isCovered
          ? "opacity-100 pointer-events-auto"
          : "opacity-0 pointer-events-none",
        phase === "idle" && "invisible",
      )}
    >
      {/* Acabamento discreto da identidade Hikari (#a855f7) */}
      <div className="pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-[#a855f7]/35 to-transparent" />
      <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(ellipse_62%_30%_at_50%_0%,rgba(168,85,247,0.08),transparent_72%)]" />
    </div>
  );
}
