import { z } from "zod";
import { validateHikariPlayerEpisodeId } from "@/lib/hikari-player";

export const EPISODE_REPORT_REASONS = [
  { id: "episode_not_loading", label: "Episódio não carrega" },
  { id: "video_not_working", label: "Vídeo não funciona" },
  { id: "audio_issue", label: "Problema no áudio" },
  { id: "wrong_subtitle", label: "Legenda incorreta" },
  { id: "wrong_episode", label: "Episódio errado" },
  { id: "other", label: "Outro problema" },
] as const;

export type EpisodeReportReason = (typeof EPISODE_REPORT_REASONS)[number]["id"];

export const EPISODE_REPORT_REASON_VALUES = [
  "episode_not_loading",
  "video_not_working",
  "audio_issue",
  "wrong_subtitle",
  "wrong_episode",
  "other",
] as const satisfies readonly EpisodeReportReason[];

export const EPISODE_REPORT_REASON_LABELS: Record<EpisodeReportReason, string> = {
  episode_not_loading: "Episódio não carrega",
  video_not_working: "Vídeo não funciona",
  audio_issue: "Problema no áudio",
  wrong_subtitle: "Legenda incorreta",
  wrong_episode: "Episódio errado",
  other: "Outro problema",
};

export const EPISODE_REPORT_OTHER_MIN_LENGTH = 5;
export const EPISODE_REPORT_DESCRIPTION_MAX_LENGTH = 500;
export const EPISODE_REPORT_MAX_BODY_BYTES = 8 * 1024;
export const EPISODE_REPORT_DEDUP_WINDOW_MINUTES = 30;
export const EPISODE_REPORT_BURST_WINDOW_MINUTES = 10;
export const EPISODE_REPORT_BURST_MAX_COUNT = 5;

export interface EpisodeReportSubmitPayload {
  animeId: string;
  internalAnimeId?: string | null;
  animeTitle?: string | null;
  episodeId?: string | null;
  episodeNumber: number;
  hikariPlayerEpisodeId?: string | null;
  reason: EpisodeReportReason;
  description?: string | null;
}

export interface ValidatedEpisodeReportInput {
  animeId: string;
  internalAnimeId: string | null;
  animeTitle: string | null;
  episodeId: string | null;
  episodeNumber: number;
  hikariPlayerEpisodeId: string | null;
  episodeKey: string;
  reason: EpisodeReportReason;
  description: string | null;
}

export interface EpisodeReportSubmitSuccessResponse {
  ok: true;
  reportId: string;
  status: string;
  message: string;
}

export interface EpisodeReportSubmitErrorResponse {
  ok: false;
  code?: string;
  error: string;
}

function stripControlChars(value: string, preserveNewlines: boolean): string {
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 0x0a && preserveNewlines) {
      out += "\n";
      continue;
    }
    if (code === 0x0d && preserveNewlines) {
      continue;
    }
    if (code <= 0x1f || code === 0x7f) {
      if (code === 0x09) {
        out += " ";
      }
      continue;
    }
    out += value[i];
  }
  return out;
}

export function sanitizeSingleLineReportText(
  value: string,
  maxLength: number,
): string {
  return stripControlChars(value, false)
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

export function sanitizeEpisodeReportDescription(
  value: string,
  maxLength: number = EPISODE_REPORT_DESCRIPTION_MAX_LENGTH,
): string {
  return stripControlChars(value, true)
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, maxLength);
}

function containsControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

const rawEpisodeReportSchema = z
  .object({
    animeId: z
      .string({ message: "Identificador do anime inválido." })
      .trim()
      .min(1, "Identificador do anime é obrigatório.")
      .max(128, "Identificador do anime excede o limite permitido.")
      .refine((v) => !containsControlChars(v), "Identificador do anime inválido."),
    internalAnimeId: z
      .string()
      .trim()
      .max(128, "Identificador interno do anime excede o limite permitido.")
      .refine((v) => !containsControlChars(v), "Identificador interno do anime inválido.")
      .optional()
      .nullable(),
    animeTitle: z
      .string()
      .max(300, "Título do anime excede o limite permitido.")
      .optional()
      .nullable(),
    episodeId: z
      .string()
      .trim()
      .max(128, "Identificador interno do episódio excede o limite permitido.")
      .refine(
        (v) => !containsControlChars(v),
        "Identificador interno do episódio inválido.",
      )
      .optional()
      .nullable(),
    episodeNumber: z
      .number({ message: "Número do episódio inválido." })
      .int("Número do episódio deve ser inteiro.")
      .min(0, "Número do episódio inválido.")
      .max(99999, "Número do episódio inválido."),
    hikariPlayerEpisodeId: z
      .string()
      .max(256, "Identificador do Hikari Player excede o limite permitido.")
      .optional()
      .nullable(),
    reason: z.enum(EPISODE_REPORT_REASON_VALUES, {
      message: "Selecione uma opção válida de problema.",
    }),
    description: z
      .string()
      .max(1000, "Descrição excede o limite permitido.")
      .optional()
      .nullable(),
  })
  .strict();

export function validateEpisodeReportPayload(
  rawBody: unknown,
):
  | { ok: true; data: ValidatedEpisodeReportInput }
  | { ok: false; error: string } {
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    return { ok: false, error: "Dados da solicitação inválidos." };
  }

  const parsed = rawEpisodeReportSchema.safeParse(rawBody);
  if (!parsed.success) {
    return {
      ok: false,
      error: parsed.error.issues[0]?.message || "Dados do relato inválidos.",
    };
  }

  const data = parsed.data;
  const hikariPlayerCheck = validateHikariPlayerEpisodeId(
    data.hikariPlayerEpisodeId ?? null,
  );
  if (!hikariPlayerCheck.valid) {
    return {
      ok: false,
      error:
        hikariPlayerCheck.error ||
        "Identificador do episódio no Hikari Player inválido.",
    };
  }

  const cleanInternalAnimeId =
    data.internalAnimeId && data.internalAnimeId.trim().length > 0
      ? data.internalAnimeId.trim()
      : null;
  const cleanAnimeTitle =
    data.animeTitle && data.animeTitle.trim().length > 0
      ? sanitizeSingleLineReportText(data.animeTitle, 200) || null
      : null;
  const cleanEpisodeId =
    data.episodeId && data.episodeId.trim().length > 0
      ? data.episodeId.trim()
      : null;

  const cleanDescription =
    typeof data.description === "string"
      ? sanitizeEpisodeReportDescription(
          data.description,
          EPISODE_REPORT_DESCRIPTION_MAX_LENGTH,
        )
      : "";

  if (data.reason === "other") {
    const rawTrimmedLength =
      typeof data.description === "string"
        ? stripControlChars(data.description, true).trim().length
        : 0;
    if (rawTrimmedLength > EPISODE_REPORT_DESCRIPTION_MAX_LENGTH) {
      return {
        ok: false,
        error: `A descrição não pode exceder ${EPISODE_REPORT_DESCRIPTION_MAX_LENGTH} caracteres.`,
      };
    }
    if (cleanDescription.length < EPISODE_REPORT_OTHER_MIN_LENGTH) {
      return {
        ok: false,
        error: `Descreva o problema encontrado (mínimo de ${EPISODE_REPORT_OTHER_MIN_LENGTH} caracteres).`,
      };
    }
  }

  const episodeKey =
    cleanEpisodeId ?? `${data.animeId.toLowerCase()}:ep:${data.episodeNumber}`;

  return {
    ok: true,
    data: {
      animeId: data.animeId,
      internalAnimeId: cleanInternalAnimeId,
      animeTitle: cleanAnimeTitle,
      episodeId: cleanEpisodeId,
      episodeNumber: data.episodeNumber,
      hikariPlayerEpisodeId: hikariPlayerCheck.value,
      episodeKey,
      reason: data.reason,
      description: data.reason === "other" ? cleanDescription : null,
    },
  };
}
