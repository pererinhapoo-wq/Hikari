import { memo } from "react";
import { cn } from "@/lib/utils";

export interface UserBadgesProps {
  isAdmin?: boolean;
  isNexus?: boolean;
  className?: string;
}

export const UserBadges = memo(function UserBadges({
  isAdmin,
  isNexus,
  className,
}: UserBadgesProps) {
  if (!isAdmin && !isNexus) return null;

  return (
    <div className={cn("inline-flex items-center gap-1.5", className)}>
      {isAdmin && (
        <span
          className="inline-flex items-center gap-1 rounded-full border border-violet-500/40 bg-violet-950/70 px-2.5 py-0.5 text-[11px] font-bold text-violet-200 shadow-[0_0_12px_rgba(168,85,247,0.35)] backdrop-blur-sm"
          title="Administrador do Sistema Hikari"
        >
          <img
            src="/assets/badges/admin-diamond.webp"
            alt="Admin"
            className="size-3.5 object-contain filter drop-shadow-[0_0_5px_rgba(168,85,247,0.95)]"
            decoding="async"
          />
          <span className="bg-gradient-to-r from-violet-200 to-fuchsia-200 bg-clip-text text-transparent">ADMIN</span>
        </span>
      )}

      {isNexus && (
        <span
          className="inline-flex items-center gap-1 rounded-full border border-cyan-500/40 bg-cyan-950/70 px-2.5 py-0.5 text-[11px] font-bold text-cyan-200 shadow-[0_0_12px_rgba(6,182,212,0.35)] backdrop-blur-sm"
          title="Hikari Nexus — Reconhecimento Especial"
        >
          <img
            src="/assets/badges/nexus-emblem.webp"
            alt="Nexus"
            className="size-3.5 object-contain filter drop-shadow-[0_0_5px_rgba(6,182,212,0.95)]"
            decoding="async"
          />
          <span className="bg-gradient-to-r from-cyan-200 to-teal-200 bg-clip-text text-transparent">NEXUS</span>
        </span>
      )}
    </div>
  );
});

UserBadges.displayName = "UserBadges";
