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
      className={cn("space-y-3", className)}
    >
      <div className="flex items-baseline gap-2 border-b border-white/[0.06] pb-1.5">
        <h2
          id="staff-heading"
          className="font-display text-[15px] sm:text-[17px] font-semibold tracking-tight text-fg"
        >
          Direção e equipe técnica
        </h2>
        <span className="text-[11.5px] font-medium tabular-nums text-subtle">
          {staff.length}
        </span>
      </div>

      <div className="grid grid-cols-1 gap-x-6 gap-y-4 md:grid-cols-2">
        {groups.map((group) => (
          <div key={group.key} className="min-w-0 space-y-1.5">
            <div className="flex items-baseline justify-between gap-2 px-0.5">
              <h3 className="text-[11.5px] font-semibold tracking-[0.02em] text-purple-300/90">
                {group.label}
              </h3>
              <span className="text-[11px] tabular-nums text-subtle/75">
                {group.members.length}
              </span>
            </div>

            <ul className="divide-y divide-white/[0.045] rounded-lg border border-white/[0.06] bg-gradient-to-br from-[#120f1e]/85 to-[#0c0a14]/85 shadow-[inset_0_1px_0_rgba(255,255,255,0.025)] overflow-hidden">
              {group.members.map((member) => {
                const interactive = Boolean(onSelectStaff);
                return (
                  <li key={`${group.key}-${member.id}-${member.role}`}>
                    {interactive ? (
                      <button
                        type="button"
                        onClick={() => onSelectStaff?.(member)}
                        className="group grid w-full grid-cols-[minmax(0,1fr)_minmax(0,auto)] items-baseline gap-3 px-3 py-1.5 text-left transition-colors duration-150 ease-out [@media(hover:hover)_and_(pointer:fine)]:hover:bg-purple-500/[0.07] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-purple-400 motion-reduce:transition-none"
                      >
                        <span
                          className="truncate text-[12.5px] sm:text-[13px] font-medium leading-snug text-fg/95 [@media(hover:hover)_and_(pointer:fine)]:group-hover:text-purple-200 transition-colors duration-150 motion-reduce:transition-none"
                          title={member.name}
                        >
                          {member.name}
                        </span>
                        <span
                          className="max-w-[160px] sm:max-w-[200px] truncate text-[11px] leading-snug text-subtle/95 text-right"
                          title={member.rolePt}
                        >
                          {member.rolePt}
                        </span>
                      </button>
                    ) : (
                      <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,auto)] items-baseline gap-3 px-3 py-1.5">
                        <span
                          className="truncate text-[12.5px] sm:text-[13px] font-medium leading-snug text-fg/95"
                          title={member.name}
                        >
                          {member.name}
                        </span>
                        <span
                          className="max-w-[160px] sm:max-w-[200px] truncate text-[11px] leading-snug text-subtle/95 text-right"
                          title={member.rolePt}
                        >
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
