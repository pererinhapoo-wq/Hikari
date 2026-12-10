import { memo } from "react";
import { cn } from "@/lib/utils";
import { getBadgeUrl } from "@/lib/static-imagekit";

export interface UserBadgesProps {
  badgeH?: boolean;
  badgeAdmin?: boolean;
  badgeNexus?: boolean;
  className?: string;
}

export const UserBadges = memo(function UserBadges({
  badgeH = false,
  badgeAdmin = false,
  badgeNexus = false,
  className,
}: UserBadgesProps) {
  if (!badgeH && !badgeAdmin && !badgeNexus) return null;

  return (
    <div
      className={cn("inline-flex items-center gap-1.5 align-middle", className)}
      data-user-badges="true"
    >
      {badgeH && (
        <span
          className="hikari-badge-slot size-[22px] sm:size-6"
          title="H — Reconhecimento Hikari"
          aria-label="H — Reconhecimento Hikari"
          data-badge="h"
        >
          <img
            src={getBadgeUrl("h-emblem.webp")}
            alt="H — Reconhecimento Hikari"
            width={24}
            height={24}
            decoding="async"
            draggable={false}
            className="hikari-badge-h-img h-full w-full object-contain pointer-events-none select-none"
          />
          <span
            aria-hidden="true"
            className="hikari-badge-sheen hikari-badge-sheen-h"
          />
        </span>
      )}

      {badgeAdmin && (
        <span
          className="hikari-badge-slot size-[22px] sm:size-6"
          title="ADMIN — Diamante azul"
          aria-label="ADMIN — Diamante azul"
          data-badge="admin"
        >
          <img
            src={getBadgeUrl("admin-diamond.webp")}
            alt="ADMIN — Diamante azul"
            width={24}
            height={24}
            decoding="async"
            draggable={false}
            className="hikari-badge-admin-img h-full w-full object-contain pointer-events-none select-none"
          />
          <span
            aria-hidden="true"
            className="hikari-badge-sheen hikari-badge-sheen-admin"
          />
        </span>
      )}

      {badgeNexus && (
        <span
          className="hikari-badge-slot size-[22px] sm:size-6"
          title="HIKARI NEXUS — Reconhecimento especial"
          aria-label="HIKARI NEXUS — Reconhecimento especial"
          data-badge="nexus"
        >
          <img
            src={getBadgeUrl("nexus-emblem.webp")}
            alt="HIKARI NEXUS — Reconhecimento especial"
            width={24}
            height={24}
            decoding="async"
            draggable={false}
            className="hikari-badge-nexus-img h-full w-full object-contain pointer-events-none select-none"
          />
          <span
            aria-hidden="true"
            className="hikari-badge-sheen hikari-badge-sheen-nexus"
          />
        </span>
      )}
    </div>
  );
});

UserBadges.displayName = "UserBadges";
