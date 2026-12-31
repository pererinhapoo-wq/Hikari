import { memo, useMemo } from "react";
import { staffRoleLabel } from "@/lib/labels";
import type { AnimeStaff } from "@/lib/types";
import { cn } from "@/lib/utils";

interface StaffGroup {
  key: string;
  label: string;
  members: Array<AnimeStaff & { rolePt: string }>;
}

const GROUP_ORDER = [
  { key: "direction", label: "Direção" },
  { key: "writing", label: "Roteiro e Obra Original" },
  { key: "art", label: "Design e Animação" },
  { key: "sound", label: "Música e Som" },
  { key: "production", label: "Produção e Outros" },
] as const;

function classifyStaffRole(rawRole: string): string {
  const role = rawRole.toLowerCase();
  if (
    role.includes("assistant director") ||
    role.includes("sound director") ||
    role.includes("art director") ||
    role.includes("animation director") ||
    role.includes("photography")
  ) {
    if (role.includes("sound")) return "sound";
    if (role.includes("art") || role.includes("animation") || role.includes("photography")) {
      return "art";
    }
    return "direction";
  }
  if (role.includes("director") || role.includes("diretor") || role.includes("direção")) {
    return "direction";
  }
  if (
    role.includes("original") ||
    role.includes("composition") ||
    role.includes("script") ||
    role.includes("screenplay") ||
    role.includes("writer") ||
    role.includes("storyboard") ||
    role.includes("roteir") ||
    role.includes("criador")
  ) {
    return "writing";
  }
  if (
    role.includes("character") ||
    role.includes("animation") ||
    role.includes("art") ||
    role.includes("color") ||
    role.includes("editing") ||
    role.includes("key animation") ||
    role.includes("design")
  ) {
    return "art";
  }
  if (
    role.includes("music") ||
    role.includes("sound") ||
    role.includes("theme") ||
    role.includes("música") ||
    role.includes("som")
  ) {
    return "sound";
  }
  return "production";
}

export interface AnimeStaffSectionProps {
  staff: AnimeStaff[];
  onSelectStaff?: (member: AnimeStaff) => void;
  className?: string;
}

export const AnimeStaffSection = memo(function AnimeStaffSection({
  staff,
  onSelectStaff,
  className,
}: AnimeStaffSectionProps) {
  const groups = useMemo<StaffGroup[]>(() => {
    const buckets = new Map<string, Array<AnimeStaff & { rolePt: string }>>();
    for (const def of GROUP_ORDER) {
      buckets.set(def.key, []);
    }

    for (const member of staff) {
      const bucketKey = classifyStaffRole(member.role || "");
      const list = buckets.get(bucketKey) ?? buckets.get("production")!;
      list.push({
        ...member,
        rolePt: staffRoleLabel(member.role) || member.role,
      });
    }

    return GROUP_ORDER.map((def) => ({
      key: def.key,
      label: def.label,
      members: buckets.get(def.key) ?? [],
    })).filter((g) => g.members.length > 0);
  }, [staff]);

  if (groups.length === 0) {
    return null;
  }

  return (
    <section
      aria-labelledby="staff-heading"
      className={cn("space-y-3.5", className)}
    >
      <div className="flex items-baseline gap-2.5 border-b border-white/[0.07] pb-2">
        <h2
          id="staff-heading"
          className="font-display text-base sm:text-lg font-semibold tracking-tight text-fg"
        >
          Direção e equipe técnica
        </h2>
        <span className="text-xs font-medium tabular-nums text-subtle">
          {staff.length}
        </span>
      </div>

      <div className="grid grid-cols-1 gap-x-8 gap-y-5 md:grid-cols-2">
        {groups.map((group) => (
          <div key={group.key} className="min-w-0 space-y-1.5">
            <h3 className="text-xs font-semibold tracking-wide text-purple-300/90">
              {group.label}
            </h3>

            <ul className="divide-y divide-white/[0.05] rounded-xl border border-white/[0.07] bg-surface/65">
              {group.members.map((member) => {
                const interactive = Boolean(onSelectStaff);
                return (
                  <li key={`${group.key}-${member.id}-${member.role}`}>
                    {interactive ? (
                      <button
                        type="button"
                        onClick={() => onSelectStaff?.(member)}
                        className="group flex w-full items-baseline justify-between gap-4 px-3.5 py-2 text-left transition-colors duration-150 ease-out [@media(hover:hover)_and_(pointer:fine)]:hover:bg-elevated/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-purple-400 motion-reduce:transition-none"
                      >
                        <span className="truncate text-[13px] font-medium text-fg [@media(hover:hover)_and_(pointer:fine)]:group-hover:text-purple-200 transition-colors duration-150 motion-reduce:transition-none">
                          {member.name}
                        </span>
                        <span className="shrink-0 text-[11.5px] text-subtle text-right">
                          {member.rolePt}
                        </span>
                      </button>
                    ) : (
                      <div className="flex items-baseline justify-between gap-4 px-3.5 py-2">
                        <span className="truncate text-[13px] font-medium text-fg">
                          {member.name}
                        </span>
                        <span className="shrink-0 text-[11.5px] text-subtle text-right">
                          {member.rolePt}
                        </span>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
      </div>
    </section>
  );
});
