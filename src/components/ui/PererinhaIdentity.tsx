import { memo } from "react";
import { cn } from "@/lib/utils";

export interface PererinhaIdentityProps {
  className?: string;
}

export const PererinhaIdentity = memo(function PererinhaIdentity({
  className,
}: PererinhaIdentityProps) {
  return (
    <div
      className={cn(
        "inline-flex items-center gap-2 rounded-xl border border-purple-500/35 bg-gradient-to-r from-purple-950/70 via-purple-900/50 to-[#18112e]/90 px-3.5 py-1.5 shadow-[0_4px_22px_rgba(168,85,247,0.3)] backdrop-blur-md transition-all duration-300 hover:border-purple-400/70 hover:shadow-[0_6px_28px_rgba(168,85,247,0.45)]",
        className
      )}
      title="Pererinha — Proprietário & Criador do Hikari"
    >
      <div className="relative size-6 shrink-0 overflow-hidden rounded-md bg-gradient-to-br from-purple-600 via-indigo-600 to-purple-900 shadow-inner flex items-center justify-center border border-purple-400/50">
        <img
          src="/assets/identity/pererinha-full.webp"
          alt="Pererinha Identity"
          className="h-full w-full object-contain filter drop-shadow-[0_0_6px_rgba(168,85,247,0.9)] motion-safe:hover:scale-105 transition-transform duration-300"
          decoding="async"
        />
      </div>

      <div className="relative flex items-center gap-1.5">
        <span className="bg-gradient-to-r from-purple-200 via-violet-300 to-fuchsia-300 bg-clip-text text-transparent font-extrabold text-sm sm:text-base tracking-wide drop-shadow-[0_2px_12px_rgba(168,85,247,0.6)]">
          Pererinha
        </span>
        <span className="relative -top-1 text-xs select-none" aria-hidden="true">
          👑
        </span>
      </div>
    </div>
  );
});

PererinhaIdentity.displayName = "PererinhaIdentity";
