import { z } from "zod";

export const SOCIAL_OPERATION_ID_MIN_LENGTH = 8;
export const SOCIAL_OPERATION_ID_MAX_LENGTH = 128;

/**
 * Formato aceito para identificadores de operação ponta a ponta (operationId / Idempotency-Key):
 * - Inicia com caractere compatível com UUIDv4, ULID, NanoID padrão ou IDs legados ([A-Za-z0-9_-])
 * - Seguido de 7 a 127 caracteres dentre [A-Za-z0-9._:-] (total entre 8 e 128)
 * - Compatível com UUIDv4, ULID, NanoID padrão (incluindo prefixos '_' e '-') e chaves legíveis de teste
 * - Rejeita strings vazias, espaços/quebras de linha, barras, vírgulas e caracteres de controle
 */
export const SOCIAL_OPERATION_ID_REGEX = /^[A-Za-z0-9_-][A-Za-z0-9._:-]{7,127}$/;

export class SocialOperationIdValidationError extends Error {
  readonly source: string;

  constructor(source: string, message: string) {
    super(message);
    this.name = "SocialOperationIdValidationError";
    this.source = source;
  }
}

/**
 * Valida estritamente um identificador de operação social sem alterá-lo nem mutá-lo.
 * - `undefined`: ausência explícita (permitida para compatibilidade com chamadores legados).
 * - Qualquer outro valor (incluindo `null`, string vazia, espaços nas bordas, tamanho fora de [8, 128]
 *   ou caracteres fora do padrão): lança `SocialOperationIdValidationError`.
 */
export function validateSocialOperationId(
  value: unknown,
  sourceLabel = "operationId",
): string | undefined {
  if (value === undefined) {
    return undefined;
  }

  if (typeof value !== "string") {
    throw new SocialOperationIdValidationError(
      sourceLabel,
      `${sourceLabel} inválido: deve ser uma string entre ${SOCIAL_OPERATION_ID_MIN_LENGTH} e ${SOCIAL_OPERATION_ID_MAX_LENGTH} caracteres.`,
    );
  }

  if (value.length === 0 || value !== value.trim()) {
    throw new SocialOperationIdValidationError(
      sourceLabel,
      `${sourceLabel} inválido: não pode ser vazio nem conter espaços nas extremidades.`,
    );
  }

  if (!SOCIAL_OPERATION_ID_REGEX.test(value)) {
    throw new SocialOperationIdValidationError(
      sourceLabel,
      `${sourceLabel} inválido: use entre ${SOCIAL_OPERATION_ID_MIN_LENGTH} e ${SOCIAL_OPERATION_ID_MAX_LENGTH} caracteres alfanuméricos ou '._:-', iniciando por letra, número, '_' ou '-'.`,
    );
  }

  return value;
}

/**
 * Schema Zod reutilizável em Server Functions para validar `operationId` opcional sem mutação.
 */
export const socialOperationIdSchema = z.string().superRefine((val, ctx) => {
  try {
    validateSocialOperationId(val, "operationId");
  } catch (err) {
    ctx.addIssue({
      code: "custom",
      message: err instanceof Error ? err.message : "operationId inválido.",
    });
  }
});

/**
 * Gera um identificador único criptograficamente forte (UUIDv4) por ação lógica do usuário.
 */
export function createSocialOperationId(): string {
  const cryptoObj = globalThis.crypto;
  if (cryptoObj && typeof cryptoObj.randomUUID === "function") {
    return cryptoObj.randomUUID();
  }
  if (cryptoObj && typeof cryptoObj.getRandomValues === "function") {
    const bytes = new Uint8Array(16);
    cryptoObj.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  throw new Error("Gerador criptográfico indisponível para criar operationId.");
}
