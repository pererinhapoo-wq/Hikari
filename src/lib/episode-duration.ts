/**
 * Utilitário centralizado para validar e formatar a duração persistida em
 * `catalog_episode.duration` (`text`) na página inicial (`EpisodeCard` e `AnimeCard`).
 *
 * Regras:
 * - Não interpreta texto arbitrário como número.
 * - Não converte segundos em minutos sem unidade explícita (`s`, `seg`, `sec`, `segundos`)
 *   ou formato relógio consolidado (`MM:SS` / `HH:MM:SS`).
 * - Segue a convenção existente em `src/lib/opening-admin-state.ts`:
 *   - `MM:SS` (`s < 60`) representa minutos e segundos (ex.: `"24:00"` -> `"24 min"`).
 *   - `HH:MM:SS` (`m < 60 && s < 60`) representa horas, minutos e segundos (ex.: `"01:24:00"` -> `"1h 24min"`).
 * - Não arredonda de forma a alterar a duração real (segundos > 0 são preservados).
 * - Valores nulos, vazios, zero, negativos ou inválidos retornam `null`.
 */

const MAX_BARE_MINUTES = 360;

function formatFromTotalSeconds(totalSeconds: number): string | null {
  if (!Number.isFinite(totalSeconds) || totalSeconds <= 0) {
    return null;
  }

  const whole = Math.floor(totalSeconds);
  if (whole <= 0) {
    return null;
  }

  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  const seconds = whole % 60;

  if (seconds === 0) {
    if (hours > 0 && minutes > 0) {
      return `${hours}h ${minutes}min`;
    }
    if (hours > 0) {
      return `${hours}h`;
    }
    if (minutes > 0) {
      return `${minutes} min`;
    }
    return null;
  }

  const parts: string[] = [];
  if (hours > 0) {
    parts.push(`${hours}h`);
  }
  if (minutes > 0) {
    parts.push(`${minutes}min`);
  }
  parts.push(`${seconds}s`);
  return parts.join(" ");
}

export function formatEpisodeDuration(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null;
  }

  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }

  // 1. Formato HH:MM:SS (convenção de opening-admin-state.ts)
  const hmsMatch = /^(\d{1,2}):(\d{2}):(\d{2})$/.exec(trimmed);
  if (hmsMatch) {
    const h = Number(hmsMatch[1]);
    const m = Number(hmsMatch[2]);
    const s = Number(hmsMatch[3]);
    if (
      Number.isInteger(h) &&
      Number.isInteger(m) &&
      Number.isInteger(s) &&
      m < 60 &&
      s < 60
    ) {
      return formatFromTotalSeconds(h * 3600 + m * 60 + s);
    }
    return null;
  }

  // 2. Formato MM:SS (convenção de opening-admin-state.ts: minutos:segundos)
  const msMatch = /^(\d{1,3}):(\d{2})$/.exec(trimmed);
  if (msMatch) {
    const m = Number(msMatch[1]);
    const s = Number(msMatch[2]);
    if (Number.isInteger(m) && Number.isInteger(s) && s < 60) {
      return formatFromTotalSeconds(m * 60 + s);
    }
    return null;
  }

  // 3. Formatos com unidade explícita: "24 min", "24m", "1h", "1h 24min", "24m 12s", "1440s"
  const unitMatch =
    /^(?:(\d{1,2})\s*(?:h|hr|hrs|hora|horas)\s*)?(?:(\d{1,3})\s*(?:m|min|mins|minuto|minutos)\s*)?(?:(\d{1,5})\s*(?:s|seg|sec|secs|segundo|segundos))?$/i.exec(
      trimmed,
    );
  if (
    unitMatch &&
    (unitMatch[1] !== undefined ||
      unitMatch[2] !== undefined ||
      unitMatch[3] !== undefined)
  ) {
    const hasHours = unitMatch[1] !== undefined;
    const hasMinutes = unitMatch[2] !== undefined;
    const hasSeconds = unitMatch[3] !== undefined;

    const h = hasHours ? Number(unitMatch[1]) : 0;
    const m = hasMinutes ? Number(unitMatch[2]) : 0;
    const s = hasSeconds ? Number(unitMatch[3]) : 0;

    if (!Number.isInteger(h) || !Number.isInteger(m) || !Number.isInteger(s)) {
      return null;
    }
    if (hasHours && hasMinutes && m >= 60) {
      return null;
    }
    if ((hasHours || hasMinutes) && hasSeconds && s >= 60) {
      return null;
    }

    return formatFromTotalSeconds(h * 3600 + m * 60 + s);
  }

  // 4. Número inteiro puro dentro da faixa plausível de minutos de episódio/filme ("24" -> "24 min")
  // Valores maiores (ex.: "1440" sem unidade "s") são rejeitados para não converter segundos sem confirmar unidade.
  if (/^\d{1,3}$/.test(trimmed)) {
    const minutes = Number(trimmed);
    if (
      Number.isInteger(minutes) &&
      minutes >= 1 &&
      minutes <= MAX_BARE_MINUTES
    ) {
      return formatFromTotalSeconds(minutes * 60);
    }
    return null;
  }

  return null;
}
