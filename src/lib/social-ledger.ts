import crypto from "node:crypto";
import type { Sql } from "@/lib/db";
import { SocialOutboxConflictError } from "@/lib/social-outbox";

export const SOCIAL_LEDGER_DEDUP_VERSION = 1;
export const SOCIAL_LEDGER_DEDUP_DOMAIN = "hikari-social-ledger-dedup-v1";
export const SOCIAL_LEDGER_HASH_VERSION = "hikari-social-ledger-hash-v1";
export const SOCIAL_LEDGER_OP_SCOPE_DOMAIN = "hikari-social-op-scope-v1";
export const SOCIAL_LEDGER_MERKLE_EMPTY_DOMAIN =
  "hikari-social-ledger-merkle-empty-v1";
export const SOCIAL_LEDGER_MERKLE_LEAF_DOMAIN =
  "hikari-social-ledger-merkle-leaf-v1";
export const SOCIAL_LEDGER_MERKLE_NODE_DOMAIN =
  "hikari-social-ledger-merkle-node-v1";

export const ZERO_HASH =
  "0000000000000000000000000000000000000000000000000000000000000000";

const HEX_64_REGEX = /^[0-9a-f]{64}$/;
const PG_INT32_MAX = 2_147_483_647;
const UINT16_MAX = 65_535;

export class SocialLedgerValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SocialLedgerValidationError";
  }
}

export class SocialLedgerConflictError extends SocialOutboxConflictError {
  readonly operationId: string;

  constructor(operationId: string, dedupKey: string, message: string) {
    super(dedupKey, message);
    this.name = "SocialLedgerConflictError";
    this.operationId = operationId;
  }
}

export class SocialLedgerIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SocialLedgerIntegrityError";
  }
}

function assertNonEmptyTrimmedUtf8String(
  value: unknown,
  label: string,
  maxBytes: number,
): { value: string; bytes: Buffer } {
  if (typeof value !== "string") {
    throw new SocialLedgerValidationError(`${label} deve ser uma string válida.`);
  }
  if (value.length === 0 || value !== value.trim()) {
    throw new SocialLedgerValidationError(
      `${label} não pode ser vazio nem conter espaços nas extremidades.`,
    );
  }
  const bytes = Buffer.from(value, "utf8");
  if (bytes.length === 0 || bytes.length > maxBytes) {
    throw new SocialLedgerValidationError(
      `${label} deve ter entre 1 e ${maxBytes} bytes UTF-8 (recebido ${bytes.length}).`,
    );
  }
  return { value, bytes };
}

function assertSafeIntegerRange(
  value: unknown,
  label: string,
  min: number,
  max: number,
): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < min ||
    value > max
  ) {
    throw new SocialLedgerValidationError(
      `${label} deve ser um inteiro seguro entre ${min} e ${max}.`,
    );
  }
  return value;
}

function assertValidHex64(value: unknown, label: string): string {
  if (typeof value !== "string") {
    throw new SocialLedgerValidationError(`${label} deve ser uma string hex-64.`);
  }
  const normalized = value.trim().toLowerCase();
  if (!HEX_64_REGEX.test(normalized)) {
    throw new SocialLedgerValidationError(
      `${label} deve conter exatamente 64 caracteres hexadecimais.`,
    );
  }
  return normalized;
}

function encodeLengthPrefixedUtf8U16(bytes: Buffer): Buffer {
  const len = Buffer.allocUnsafe(2);
  len.writeUInt16BE(bytes.length, 0);
  return Buffer.concat([len, bytes]);
}

function encodeLengthPrefixedNullableStringU32(value: string | null): Buffer {
  if (value === null) {
    return Buffer.from([0x00]);
  }
  const bytes = Buffer.from(value, "utf8");
  const header = Buffer.allocUnsafe(5);
  header.writeUInt8(0x01, 0);
  header.writeUInt32BE(bytes.length, 1);
  return Buffer.concat([header, bytes]);
}

function encodeUInt16(value: number): Buffer {
  const buf = Buffer.allocUnsafe(2);
  buf.writeUInt16BE(value, 0);
  return buf;
}

function encodeUInt32(value: number): Buffer {
  const buf = Buffer.allocUnsafe(4);
  buf.writeUInt32BE(value, 0);
  return buf;
}

/**
 * Serialização JSON canônica compatível com round-trip em PostgreSQL `jsonb`:
 * - Chaves de objetos ordenadas deterministicamente (UTF-16 / code unit order)
 * - Chaves com valor `undefined` omitidas (igual ao PostgreSQL jsonb)
 * - Elementos `undefined` em arrays normalizados como `null`
 * - `-0` normalizado para `0`; `NaN`/`Infinity` rejeitados
 */
export function canonicalJsonStringify(value: unknown): string {
  const normalize = (input: unknown): unknown => {
    if (input === undefined || input === null) {
      return null;
    }
    if (typeof input === "number") {
      if (!Number.isFinite(input)) {
        throw new SocialLedgerValidationError(
          "Payload JSON canônico não aceita números não finitos (NaN/Infinity).",
        );
      }
      return Object.is(input, -0) ? 0 : input;
    }
    if (typeof input === "boolean" || typeof input === "string") {
      return input;
    }
    if (input instanceof Date) {
      if (Number.isNaN(input.getTime())) {
        throw new SocialLedgerValidationError("Data inválida no payload JSON.");
      }
      return input.toISOString();
    }
    if (typeof input === "bigint") {
      throw new SocialLedgerValidationError(
        "Payload JSON canônico não aceita BigInt sem serialização explícita.",
      );
    }
    if (Array.isArray(input)) {
      return input.map((item) => (item === undefined ? null : normalize(item)));
    }
    if (typeof input === "object") {
      const sortedObj: Record<string, unknown> = {};
      const record = input as Record<string, unknown>;
      const keys = Object.keys(record).sort();
      for (const key of keys) {
        const prop = record[key];
        if (prop !== undefined) {
          sortedObj[key] = normalize(prop);
        }
      }
      return sortedObj;
    }
    throw new SocialLedgerValidationError(
      `Tipo não suportado no payload JSON canônico: ${typeof input}`,
    );
  };

  return JSON.stringify(normalize(value));
}

/**
 * Normaliza timestamp para representação UTC com precisão de microssegundos
 * (`YYYY-MM-DDTHH:mm:ss.uuuuuuZ`) sem descartar milissegundos ou sub-milissegundos.
 */
export function canonicalizeRecordedAt(recordedAt: string | Date): string {
  if (recordedAt instanceof Date) {
    if (Number.isNaN(recordedAt.getTime())) {
      throw new SocialLedgerValidationError("recordedAt inválido (Date NaN).");
    }
    const iso = recordedAt.toISOString();
    // YYYY-MM-DDTHH:mm:ss.sssZ -> pad ms to 6 microseconds
    return iso.replace(/\.(\d{3})Z$/, ".$1000Z");
  }

  if (typeof recordedAt !== "string" || !recordedAt.trim()) {
    throw new SocialLedgerValidationError("recordedAt inválido.");
  }

  const raw = recordedAt.trim();
  const match = raw.match(
    /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}(?::?\d{2})?)$/,
  );
  if (!match) {
    const parsed = new Date(raw);
    if (Number.isNaN(parsed.getTime())) {
      throw new SocialLedgerValidationError(`recordedAt inválido: ${raw}`);
    }
    return parsed.toISOString().replace(/\.(\d{3})Z$/, ".$1000Z");
  }

  const [, datePart, timePart, fracPart = "", tzPart] = match;
  const subSecondsUs = fracPart.slice(0, 6).padEnd(6, "0");

  // Compute UTC second precision via Date while preserving exact microsecond fractional part
  let normalizedTz = tzPart;
  if (/^[+-]\d{2}$/.test(normalizedTz)) {
    normalizedTz = `${normalizedTz}:00`;
  } else if (/^[+-]\d{4}$/.test(normalizedTz)) {
    normalizedTz = `${normalizedTz.slice(0, 3)}:${normalizedTz.slice(3)}`;
  }

  const parsedSecond = new Date(`${datePart}T${timePart}${normalizedTz}`);
  if (Number.isNaN(parsedSecond.getTime())) {
    throw new SocialLedgerValidationError(`recordedAt inválido: ${raw}`);
  }

  const utcPrefix = parsedSecond.toISOString().slice(0, 19);
  return `${utcPrefix}.${subSecondsUs}Z`;
}

/**
 * Deriva um `operationId` escopado por ator no ledger a partir de um
 * `operationId` / `Idempotency-Key` fornecido pelo cliente.
 * Garante isolamento entre atores distintos usando a mesma chave cliente
 * (preserva Cenário E) mantendo PK global única em `social_operations`.
 */
export function deriveScopedLedgerOperationId(
  actorId: string,
  clientOperationId: string,
): string {
  const cleanActor = assertNonEmptyTrimmedUtf8String(actorId, "actorId", 64);
  const cleanOp = assertNonEmptyTrimmedUtf8String(
    clientOperationId,
    "clientOperationId",
    128,
  );
  const input = Buffer.concat([
    Buffer.from(SOCIAL_LEDGER_OP_SCOPE_DOMAIN, "utf8"),
    Buffer.from([0x00]),
    encodeLengthPrefixedUtf8U16(cleanActor.bytes),
    encodeLengthPrefixedUtf8U16(cleanOp.bytes),
  ]);
  const digest = crypto.createHash("sha256").update(input).digest("hex");
  return `op1:${digest}`;
}

export function formatRelationshipAggregateId(
  actorId: string,
  targetUserId: string,
): string {
  const cleanActor = assertNonEmptyTrimmedUtf8String(actorId, "actorId", 64);
  const cleanTarget = assertNonEmptyTrimmedUtf8String(
    targetUserId,
    "targetUserId",
    64,
  );
  const aggregateId = `rel:${cleanActor.value}:${cleanTarget.value}`;
  assertNonEmptyTrimmedUtf8String(aggregateId, "aggregateId", 128);
  return aggregateId;
}

export function sortAggregateIdsCanonical(
  aggregateIds: readonly string[],
): string[] {
  const unique = new Set<string>();
  for (const id of aggregateIds) {
    const validated = assertNonEmptyTrimmedUtf8String(id, "aggregateId", 128);
    unique.add(validated.value);
  }
  return Array.from(unique).sort((a, b) =>
    Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8")),
  );
}

/**
 * Composição binária canônica normativa da DedupKey (Etapa 2A.7):
 * - Prefixo de domínio
 * - Versão do formato (`UINT8(1)`)
 * - `operationId` (`UINT16_BE(len) || UTF8`, 1..128 bytes)
 * - `aggregateId` (`UINT16_BE(len) || UTF8`, 1..128 bytes)
 * - `aggregateVersion` (`UINT32_BE`, inteiro >= 1)
 * - `eventSeq` (`UINT16_BE`, inteiro 0..65535)
 * - `eventType` (`UINT16_BE(len) || UTF8`, 1..64 bytes)
 */
export function generateCanonicalDedupKey(params: {
  operationId: string;
  aggregateId: string;
  aggregateVersion: number;
  eventSeq: number;
  eventType: string;
}): string {
  const op = assertNonEmptyTrimmedUtf8String(
    params.operationId,
    "operationId",
    128,
  );
  const agg = assertNonEmptyTrimmedUtf8String(
    params.aggregateId,
    "aggregateId",
    128,
  );
  const ver = assertSafeIntegerRange(
    params.aggregateVersion,
    "aggregateVersion",
    1,
    PG_INT32_MAX,
  );
  const seq = assertSafeIntegerRange(
    params.eventSeq,
    "eventSeq",
    0,
    UINT16_MAX,
  );
  const type = assertNonEmptyTrimmedUtf8String(
    params.eventType,
    "eventType",
    64,
  );

  const frame = Buffer.concat([
    Buffer.from(SOCIAL_LEDGER_DEDUP_DOMAIN, "utf8"),
    Buffer.from([SOCIAL_LEDGER_DEDUP_VERSION]),
    encodeLengthPrefixedUtf8U16(op.bytes),
    encodeLengthPrefixedUtf8U16(agg.bytes),
    encodeUInt32(ver),
    encodeUInt16(seq),
    encodeLengthPrefixedUtf8U16(type.bytes),
  ]);

  return crypto.createHash("sha256").update(frame).digest("hex");
}

export interface EventHashInput {
  aggregateId: string;
  aggregateVersion: number;
  eventSeq: number;
  eventType: string;
  operationId: string;
  actorId: string;
  targetUserId: string;
  payload: Record<string, unknown>;
  epochId: string;
  recordedAt: string | Date;
  previousHash: string;
}

export function computeEventHash(params: EventHashInput): string {
  const epoch = assertNonEmptyTrimmedUtf8String(params.epochId, "epochId", 64);
  const eventType = assertNonEmptyTrimmedUtf8String(
    params.eventType,
    "eventType",
    64,
  );
  const actor = assertNonEmptyTrimmedUtf8String(params.actorId, "actorId", 64);
  const target = assertNonEmptyTrimmedUtf8String(
    params.targetUserId,
    "targetUserId",
    64,
  );
  const op = assertNonEmptyTrimmedUtf8String(
    params.operationId,
    "operationId",
    128,
  );
  const agg = assertNonEmptyTrimmedUtf8String(
    params.aggregateId,
    "aggregateId",
    128,
  );
  const ver = assertSafeIntegerRange(
    params.aggregateVersion,
    "aggregateVersion",
    1,
    PG_INT32_MAX,
  );
  const seq = assertSafeIntegerRange(
    params.eventSeq,
    "eventSeq",
    0,
    UINT16_MAX,
  );
  const prevHashHex = assertValidHex64(params.previousHash, "previousHash");
  const canonicalPayload = canonicalJsonStringify(params.payload ?? {});
  const canonicalTime = canonicalizeRecordedAt(params.recordedAt);

  const frame = Buffer.concat([
    Buffer.from(SOCIAL_LEDGER_HASH_VERSION, "utf8"),
    Buffer.from([0x00]),
    encodeLengthPrefixedNullableStringU32(epoch.value),
    encodeLengthPrefixedNullableStringU32(eventType.value),
    encodeLengthPrefixedNullableStringU32(actor.value),
    encodeLengthPrefixedNullableStringU32(target.value),
    encodeLengthPrefixedNullableStringU32(op.value),
    encodeLengthPrefixedNullableStringU32(agg.value),
    encodeUInt32(ver),
    encodeUInt16(seq),
    encodeLengthPrefixedNullableStringU32(canonicalPayload),
    encodeLengthPrefixedNullableStringU32(canonicalTime),
    Buffer.from(prevHashHex, "hex"),
  ]);

  return crypto.createHash("sha256").update(frame).digest("hex");
}

export function computeRequestFingerprint(params: {
  actorId: string;
  targetUserId: string;
  operationType: string;
  payload?: Record<string, unknown>;
}): string {
  const cleanActor = assertNonEmptyTrimmedUtf8String(
    params.actorId,
    "actorId",
    64,
  ).value;
  const cleanTarget = assertNonEmptyTrimmedUtf8String(
    params.targetUserId,
    "targetUserId",
    64,
  ).value;
  const cleanOpType = assertNonEmptyTrimmedUtf8String(
    params.operationType,
    "operationType",
    64,
  ).value;

  const canonical = canonicalJsonStringify({
    actorId: cleanActor,
    targetUserId: cleanTarget,
    operationType: cleanOpType,
    payload: params.payload ?? {},
  });
  return crypto.createHash("sha256").update(canonical, "utf8").digest("hex");
}

export interface SocialAggregateManifestInput {
  aggregateId: string;
  lastVersion: number;
  lastEventSeq: number;
  lastEventHash: string;
  epochId: string;
}

export function computeManifestLeafHash(
  manifest: SocialAggregateManifestInput,
): string {
  const agg = assertNonEmptyTrimmedUtf8String(
    manifest.aggregateId,
    "aggregateId",
    128,
  );
  const ver = assertSafeIntegerRange(
    manifest.lastVersion,
    "lastVersion",
    1,
    PG_INT32_MAX,
  );
  const seq = assertSafeIntegerRange(
    manifest.lastEventSeq,
    "lastEventSeq",
    0,
    UINT16_MAX,
  );
  const hashHex = assertValidHex64(manifest.lastEventHash, "lastEventHash");
  const epoch = assertNonEmptyTrimmedUtf8String(manifest.epochId, "epochId", 64);

  const leafFrame = Buffer.concat([
    Buffer.from(SOCIAL_LEDGER_MERKLE_LEAF_DOMAIN, "utf8"),
    Buffer.from([0x00]),
    encodeLengthPrefixedUtf8U16(agg.bytes),
    encodeUInt32(ver),
    encodeUInt16(seq),
    Buffer.from(hashHex, "hex"),
    encodeLengthPrefixedUtf8U16(epoch.bytes),
  ]);

  return crypto.createHash("sha256").update(leafFrame).digest("hex");
}

function hashMerklePair(left: Buffer, right: Buffer): Buffer {
  const nodeDomain = Buffer.from(SOCIAL_LEDGER_MERKLE_NODE_DOMAIN, "utf8");
  const combined = Buffer.concat([
    nodeDomain,
    Buffer.from([0x00]),
    left,
    right,
  ]);
  return crypto.createHash("sha256").update(combined).digest();
}

export function computeMerkleRoot(leafHashes: readonly string[]): string {
  if (leafHashes.length === 0) {
    return crypto
      .createHash("sha256")
      .update(SOCIAL_LEDGER_MERKLE_EMPTY_DOMAIN, "utf8")
      .digest("hex");
  }

  let currentLevel: Buffer[] = leafHashes.map((h, idx) => {
    const valid = assertValidHex64(h, `leafHashes[${idx}]`);
    return Buffer.from(valid, "hex");
  });

  while (currentLevel.length > 1) {
    if (currentLevel.length % 2 !== 0) {
      currentLevel.push(Buffer.from(currentLevel[currentLevel.length - 1]));
    }
    const nextLevel: Buffer[] = [];
    for (let i = 0; i < currentLevel.length; i += 2) {
      nextLevel.push(hashMerklePair(currentLevel[i], currentLevel[i + 1]));
    }
    currentLevel = nextLevel;
  }

  return currentLevel[0].toString("hex");
}

export interface MerkleProofStep {
  position: "left" | "right";
  hash: string;
}

export interface MerkleProof {
  rootHash: string;
  leafHash: string;
  leafIndex: number;
  leafCount: number;
  steps: MerkleProofStep[];
}

export function generateMerkleProof(
  leafHashes: readonly string[],
  leafIndex: number,
): MerkleProof {
  if (leafHashes.length === 0) {
    throw new SocialLedgerValidationError(
      "Não é possível gerar Merkle Proof para árvore vazia.",
    );
  }
  const index = assertSafeIntegerRange(
    leafIndex,
    "leafIndex",
    0,
    leafHashes.length - 1,
  );

  let currentLevel: Buffer[] = leafHashes.map((h, i) =>
    Buffer.from(assertValidHex64(h, `leafHashes[${i}]`), "hex"),
  );
  const leafHash = currentLevel[index].toString("hex");
  const steps: MerkleProofStep[] = [];
  let cursor = index;

  while (currentLevel.length > 1) {
    if (currentLevel.length % 2 !== 0) {
      currentLevel.push(Buffer.from(currentLevel[currentLevel.length - 1]));
    }
    const isRight = cursor % 2 === 1;
    const siblingIndex = isRight ? cursor - 1 : cursor + 1;
    steps.push({
      position: isRight ? "left" : "right",
      hash: currentLevel[siblingIndex].toString("hex"),
    });

    const nextLevel: Buffer[] = [];
    for (let i = 0; i < currentLevel.length; i += 2) {
      nextLevel.push(hashMerklePair(currentLevel[i], currentLevel[i + 1]));
    }
    currentLevel = nextLevel;
    cursor = Math.floor(cursor / 2);
  }

  return {
    rootHash: currentLevel[0].toString("hex"),
    leafHash,
    leafIndex: index,
    leafCount: leafHashes.length,
    steps,
  };
}

export function verifyMerkleProof(proof: MerkleProof): boolean {
  try {
    let current: Buffer = Buffer.from(
      assertValidHex64(proof.leafHash, "proof.leafHash"),
      "hex",
    );
    const expectedRoot: Buffer = Buffer.from(
      assertValidHex64(proof.rootHash, "proof.rootHash"),
      "hex",
    );

    for (let i = 0; i < proof.steps.length; i++) {
      const step = proof.steps[i];
      const sibling: Buffer = Buffer.from(
        assertValidHex64(step.hash, `proof.steps[${i}].hash`),
        "hex",
      );
      if (step.position === "left") {
        current = hashMerklePair(sibling, current);
      } else if (step.position === "right") {
        current = hashMerklePair(current, sibling);
      } else {
        return false;
      }
    }

    return crypto.timingSafeEqual(current, expectedRoot);
  } catch {
    return false;
  }
}

export function sortManifestsCanonical<
  T extends SocialAggregateManifestInput,
>(manifests: readonly T[]): T[] {
  const seen = new Set<string>();
  const copy = [...manifests];
  for (const m of copy) {
    const clean = assertNonEmptyTrimmedUtf8String(
      m.aggregateId,
      "aggregateId",
      128,
    ).value;
    if (seen.has(clean)) {
      throw new SocialLedgerIntegrityError(
        `Manifesto duplicado detectado para aggregateId="${clean}".`,
      );
    }
    seen.add(clean);
  }
  return copy.sort((a, b) =>
    Buffer.compare(
      Buffer.from(a.aggregateId.trim(), "utf8"),
      Buffer.from(b.aggregateId.trim(), "utf8"),
    ),
  );
}

export function computeManifestsMerkleRoot(
  manifests: readonly SocialAggregateManifestInput[],
): string {
  const sorted = sortManifestsCanonical(manifests);
  const leaves = sorted.map((m) => computeManifestLeafHash(m));
  return computeMerkleRoot(leaves);
}

export function generateManifestMerkleProof(
  manifests: readonly SocialAggregateManifestInput[],
  aggregateId: string,
): MerkleProof {
  const cleanId = assertNonEmptyTrimmedUtf8String(
    aggregateId,
    "aggregateId",
    128,
  ).value;
  const sorted = sortManifestsCanonical(manifests);
  const idx = sorted.findIndex((m) => m.aggregateId.trim() === cleanId);
  if (idx < 0) {
    throw new SocialLedgerValidationError(
      `Manifesto não encontrado para aggregateId="${cleanId}".`,
    );
  }
  const leaves = sorted.map((m) => computeManifestLeafHash(m));
  return generateMerkleProof(leaves, idx);
}

export function verifyManifestMerkleProof(
  manifest: SocialAggregateManifestInput,
  proof: MerkleProof,
  expectedRootHash?: string,
): boolean {
  try {
    const leafHash = computeManifestLeafHash(manifest);
    if (leafHash !== proof.leafHash) {
      return false;
    }
    if (expectedRootHash && proof.rootHash !== expectedRootHash) {
      return false;
    }
    return verifyMerkleProof(proof);
  } catch {
    return false;
  }
}

export interface SocialOperationRecord {
  operationId: string;
  actorId: string;
  operationType: string;
  requestFingerprint: string;
  status: "completed" | "failed";
  resultSummary: Record<string, unknown>;
  createdAt: string | Date;
  completedAt: string | Date;
}

function parseJsonObjectColumn(raw: unknown): Record<string, unknown> {
  if (!raw) return {};
  const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {};
  }
  return parsed as Record<string, unknown>;
}

/**
 * Reivindica ou valida replay/conflito em `social_operations` seguindo o Modelo A
 * (sem estado `pending` órfão: a linha nasce apenas na mesma transação que fará commit
 * como `completed` com `resultSummary`, ou é revertida integralmente no ROLLBACK).
 */
export async function claimSocialOperationInTx(
  tx: Sql,
  params: {
    operationId: string;
    actorId: string;
    operationType: string;
    requestFingerprint: string;
    dedupKeyForConflict?: string;
  },
): Promise<
  | { claimed: true; operation: SocialOperationRecord }
  | { claimed: false; operation: SocialOperationRecord }
> {
  const operationId = assertNonEmptyTrimmedUtf8String(
    params.operationId,
    "operationId",
    128,
  ).value;
  const actorId = assertNonEmptyTrimmedUtf8String(
    params.actorId,
    "actorId",
    64,
  ).value;
  const operationType = assertNonEmptyTrimmedUtf8String(
    params.operationType,
    "operationType",
    64,
  ).value;
  const requestFingerprint = assertValidHex64(
    params.requestFingerprint,
    "requestFingerprint",
  );
  const conflictDedupKey = params.dedupKeyForConflict ?? operationId;

  const inserted = await tx<SocialOperationRecord>`
    INSERT INTO "social_operations" (
      "operationId",
      "actorId",
      "operationType",
      "requestFingerprint",
      "status",
      "resultSummary",
      "createdAt",
      "completedAt"
    ) VALUES (
      ${operationId},
      ${actorId},
      ${operationType},
      ${requestFingerprint},
      'completed',
      '{}'::jsonb,
      clock_timestamp(),
      clock_timestamp()
    )
    ON CONFLICT ("operationId") DO NOTHING
    RETURNING
      "operationId",
      "actorId",
      "operationType",
      "requestFingerprint",
      "status",
      "resultSummary",
      "createdAt",
      "completedAt"
  `;

  if (inserted.length > 0) {
    const rec = inserted[0];
    return {
      claimed: true,
      operation: {
        ...rec,
        resultSummary: parseJsonObjectColumn(rec.resultSummary),
      },
    };
  }

  const existingRows = await tx<SocialOperationRecord>`
    SELECT
      "operationId",
      "actorId",
      "operationType",
      "requestFingerprint",
      "status",
      "resultSummary",
      "createdAt",
      "completedAt"
    FROM "social_operations"
    WHERE "operationId" = ${operationId}
    LIMIT 1
  `;

  const existing = existingRows[0];
  if (!existing) {
    throw new SocialLedgerIntegrityError(
      `Falha ao reivindicar operationId "${operationId}" em social_operations.`,
    );
  }

  if (existing.actorId !== actorId) {
    throw new SocialLedgerConflictError(
      operationId,
      conflictDedupKey,
      "Idempotency-Key já utilizado por outro usuário.",
    );
  }
  if (existing.operationType !== operationType) {
    throw new SocialLedgerConflictError(
      operationId,
      conflictDedupKey,
      "Idempotency-Key já utilizado em uma ação incompatível.",
    );
  }
  if (existing.requestFingerprint !== requestFingerprint) {
    throw new SocialLedgerConflictError(
      operationId,
      conflictDedupKey,
      "Idempotency-Key já utilizado para outro destinatário ou payload incompatível.",
    );
  }
  if (existing.status !== "completed") {
    throw new SocialLedgerConflictError(
      operationId,
      conflictDedupKey,
      `Operação "${operationId}" encontra-se com status "${existing.status}" e não pode ser reexecutada.`,
    );
  }

  return {
    claimed: false,
    operation: {
      ...existing,
      resultSummary: parseJsonObjectColumn(existing.resultSummary),
    },
  };
}

export async function finalizeSocialOperationInTx(
  tx: Sql,
  params: {
    operationId: string;
    resultSummary: Record<string, unknown>;
  },
): Promise<void> {
  const operationId = assertNonEmptyTrimmedUtf8String(
    params.operationId,
    "operationId",
    128,
  ).value;

  const updated = await tx<{ operationId: string }>`
    UPDATE "social_operations"
    SET
      "status" = 'completed',
      "resultSummary" = ${canonicalJsonStringify(params.resultSummary ?? {})}::jsonb,
      "completedAt" = clock_timestamp()
    WHERE "operationId" = ${operationId}
    RETURNING "operationId"
  `;

  if (updated.length === 0) {
    throw new SocialLedgerIntegrityError(
      `Operação "${operationId}" não encontrada para finalização em social_operations.`,
    );
  }
}

export async function findSocialOperationById(
  sql: Sql,
  operationId: string,
): Promise<SocialOperationRecord | null> {
  const cleanOp = assertNonEmptyTrimmedUtf8String(
    operationId,
    "operationId",
    128,
  ).value;
  const rows = await sql<SocialOperationRecord>`
    SELECT
      "operationId",
      "actorId",
      "operationType",
      "requestFingerprint",
      "status",
      "resultSummary",
      "createdAt",
      "completedAt"
    FROM "social_operations"
    WHERE "operationId" = ${cleanOp}
    LIMIT 1
  `;
  const row = rows[0];
  if (!row) return null;
  return {
    ...row,
    resultSummary: parseJsonObjectColumn(row.resultSummary),
  };
}

/**
 * Adquire locks `FOR UPDATE` em `social_aggregate_versions` em ordem
 * lexicográfica canônica (ordem de bytes UTF-8), garantindo ausência de deadlock
 * em mutações que envolvem múltiplos agregados (ex.: accept_request, block).
 */
export async function lockSocialAggregatesInTx(
  tx: Sql,
  aggregateIds: readonly string[],
): Promise<Map<string, number>> {
  const sortedIds = sortAggregateIdsCanonical(aggregateIds);
  const versions = new Map<string, number>();

  for (const aggregateId of sortedIds) {
    await tx`
      INSERT INTO "social_aggregate_versions" (
        "aggregateId",
        "currentVersion",
        "updatedAt"
      )
      VALUES (${aggregateId}, 0, clock_timestamp())
      ON CONFLICT ("aggregateId") DO NOTHING
    `;
    const rows = await tx<{ currentVersion: number }>`
      SELECT "currentVersion"
      FROM "social_aggregate_versions"
      WHERE "aggregateId" = ${aggregateId}
      FOR UPDATE
    `;
    if (rows.length === 0) {
      throw new SocialLedgerIntegrityError(
        `Falha ao bloquear agregado "${aggregateId}" em social_aggregate_versions.`,
      );
    }
    versions.set(aggregateId, Number(rows[0].currentVersion));
  }

  return versions;
}

let cachedActiveEpochId: { epochId: string; timestamp: number } | null = null;
const EPOCH_CACHE_TTL_MS = 60_000;

export function clearActiveSocialEpochCache(): void {
  cachedActiveEpochId = null;
}

/**
 * Reserva a próxima versão monotônica para o agregado já bloqueado em transação.
 * Executado atomicamente via upsert retornando currentVersion incrementado.
 */
export async function reserveAggregateVersionInTx(
  tx: Sql,
  aggregateId: string,
): Promise<number> {
  const cleanAggId = assertNonEmptyTrimmedUtf8String(
    aggregateId,
    "aggregateId",
    128,
  ).value;

  const rows = await tx<{ currentVersion: number }>`
    INSERT INTO "social_aggregate_versions" (
      "aggregateId",
      "currentVersion",
      "updatedAt"
    )
    VALUES (${cleanAggId}, 1, clock_timestamp())
    ON CONFLICT ("aggregateId") DO UPDATE
    SET
      "currentVersion" = "social_aggregate_versions"."currentVersion" + 1,
      "updatedAt" = clock_timestamp()
    RETURNING "currentVersion"
  `;

  const nextVersion = Number(rows[0]?.currentVersion ?? 0);
  if (nextVersion <= 0 || nextVersion >= PG_INT32_MAX) {
    throw new SocialLedgerIntegrityError(
      `Versão do agregado "${cleanAggId}" atingiu o limite máximo (${nextVersion}).`,
    );
  }

  return nextVersion;
}

export async function resolveActiveSocialEpochIdInTx(
  tx: Sql,
  preferredEpochId?: string,
): Promise<string> {
  if (preferredEpochId !== undefined) {
    const clean = assertNonEmptyTrimmedUtf8String(
      preferredEpochId,
      "epochId",
      64,
    ).value;
    const rows = await tx<{ epochId: string; status: string }>`
      SELECT "epochId", "status"
      FROM "social_epochs"
      WHERE "epochId" = ${clean}
      LIMIT 1
    `;
    if (!rows[0]) {
      throw new SocialLedgerIntegrityError(
        `Época "${clean}" não encontrada em social_epochs.`,
      );
    }
    if (rows[0].status === "closed") {
      throw new SocialLedgerIntegrityError(
        `Época "${clean}" está fechada e não aceita novos eventos.`,
      );
    }
    return rows[0].epochId;
  }

  const now = Date.now();
  if (cachedActiveEpochId && now - cachedActiveEpochId.timestamp < EPOCH_CACHE_TTL_MS) {
    return cachedActiveEpochId.epochId;
  }

  const activeRows = await tx<{ epochId: string }>`
    SELECT "epochId"
    FROM "social_epochs"
    WHERE "status" = 'active'
    LIMIT 1
  `;
  if (!activeRows[0]) {
    throw new SocialLedgerIntegrityError(
      "Nenhuma época ativa encontrada em social_epochs.",
    );
  }
  cachedActiveEpochId = { epochId: activeRows[0].epochId, timestamp: now };
  return activeRows[0].epochId;
}

export async function appendSocialLedgerEventInTx(
  tx: Sql,
  params: {
    epochId?: string;
    eventType: string;
    actorId: string;
    targetUserId: string;
    operationId: string;
    aggregateId: string;
    aggregateVersion: number;
    eventSeq: number;
    payload?: Record<string, unknown>;
    previousHash?: string;
    recordedAt?: Date | string;
  },
): Promise<{
  eventId: number;
  eventHash: string;
  dedupKey: string;
  previousHash: string;
  recordedAt: string;
}> {
  const epochId = await resolveActiveSocialEpochIdInTx(tx, params.epochId);
  const eventType = assertNonEmptyTrimmedUtf8String(
    params.eventType,
    "eventType",
    64,
  ).value;
  const actorId = assertNonEmptyTrimmedUtf8String(
    params.actorId,
    "actorId",
    64,
  ).value;
  const targetUserId = assertNonEmptyTrimmedUtf8String(
    params.targetUserId,
    "targetUserId",
    64,
  ).value;
  const operationId = assertNonEmptyTrimmedUtf8String(
    params.operationId,
    "operationId",
    128,
  ).value;
  const aggregateId = assertNonEmptyTrimmedUtf8String(
    params.aggregateId,
    "aggregateId",
    128,
  ).value;
  const aggregateVersion = assertSafeIntegerRange(
    params.aggregateVersion,
    "aggregateVersion",
    1,
    PG_INT32_MAX,
  );
  const eventSeq = assertSafeIntegerRange(
    params.eventSeq,
    "eventSeq",
    0,
    UINT16_MAX,
  );
  const payload = params.payload ?? {};

  // Read aggregate version, latest persisted event and manifest in lockstep concurrently
  const [aggRows, lastEventRows, manifestRows] = await Promise.all([
    tx<{ currentVersion: number }>`
      SELECT "currentVersion"
      FROM "social_aggregate_versions"
      WHERE "aggregateId" = ${aggregateId}
      FOR UPDATE
    `,
    tx<{
      aggregateVersion: number;
      eventSeq: number;
      eventHash: string;
    }>`
      SELECT "aggregateVersion", "eventSeq", "eventHash"
      FROM "social_ledger_events"
      WHERE "aggregateId" = ${aggregateId}
      ORDER BY "aggregateVersion" DESC, "eventSeq" DESC
      LIMIT 1
    `,
    tx<{
      lastVersion: number;
      lastEventSeq: number;
      lastEventHash: string;
    }>`
      SELECT "lastVersion", "lastEventSeq", "lastEventHash"
      FROM "social_aggregate_manifests"
      WHERE "aggregateId" = ${aggregateId}
      FOR UPDATE
    `,
  ]);

  if (aggRows.length === 0) {
    throw new SocialLedgerIntegrityError(
      `Agregado "${aggregateId}" não inicializado em social_aggregate_versions antes do append.`,
    );
  }
  const currentVersion = Number(aggRows[0].currentVersion);
  if (aggregateVersion > currentVersion) {
    throw new SocialLedgerIntegrityError(
      `aggregateVersion (${aggregateVersion}) excede currentVersion (${currentVersion}) para "${aggregateId}".`,
    );
  }

  const lastEvent = lastEventRows[0];
  const manifest = manifestRows[0];

  if (lastEvent && manifest) {
    if (
      Number(manifest.lastVersion) !== Number(lastEvent.aggregateVersion) ||
      Number(manifest.lastEventSeq) !== Number(lastEvent.eventSeq) ||
      manifest.lastEventHash !== lastEvent.eventHash
    ) {
      throw new SocialLedgerIntegrityError(
        `Divergência detectada entre social_aggregate_manifests e social_ledger_events para "${aggregateId}".`,
      );
    }
  } else if (Boolean(lastEvent) !== Boolean(manifest)) {
    throw new SocialLedgerIntegrityError(
      `Estado inconsistente entre eventos e manifesto para "${aggregateId}".`,
    );
  }

  if (lastEvent) {
    const lastVer = Number(lastEvent.aggregateVersion);
    const lastSeq = Number(lastEvent.eventSeq);
    const isStrictlyMonotonic =
      aggregateVersion > lastVer ||
      (aggregateVersion === lastVer && eventSeq > lastSeq);
    if (!isStrictlyMonotonic) {
      throw new SocialLedgerIntegrityError(
        `Ordenação não monotônica em "${aggregateId}": novo (${aggregateVersion}, ${eventSeq}) <= último (${lastVer}, ${lastSeq}).`,
      );
    }
  }

  const derivedPrevHash = lastEvent?.eventHash ?? ZERO_HASH;
  if (params.previousHash !== undefined) {
    const providedPrev = assertValidHex64(params.previousHash, "previousHash");
    if (providedPrev !== derivedPrevHash) {
      throw new SocialLedgerIntegrityError(
        `previousHash divergente para "${aggregateId}": esperado ${derivedPrevHash}, recebido ${providedPrev}.`,
      );
    }
  }

  const dedupKey = generateCanonicalDedupKey({
    operationId,
    aggregateId,
    aggregateVersion,
    eventSeq,
    eventType,
  });

  const recordedAtInput =
    params.recordedAt !== undefined ? params.recordedAt : new Date();
  const canonicalRecordedAt = canonicalizeRecordedAt(recordedAtInput);
  const recordedAtDb = new Date(canonicalRecordedAt);

  const eventHash = computeEventHash({
    aggregateId,
    aggregateVersion,
    eventSeq,
    eventType,
    operationId,
    actorId,
    targetUserId,
    payload,
    epochId,
    recordedAt: canonicalRecordedAt,
    previousHash: derivedPrevHash,
  });

  let inserted: { id: number }[];
  try {
    inserted = await tx<{ id: number }>`
      INSERT INTO "social_ledger_events" (
        "epochId",
        "eventType",
        "actorId",
        "targetUserId",
        "operationId",
        "aggregateId",
        "aggregateVersion",
        "eventSeq",
        "dedupKey",
        "payload",
        "previousHash",
        "eventHash",
        "recordedAt"
      ) VALUES (
        ${epochId},
        ${eventType},
        ${actorId},
        ${targetUserId},
        ${operationId},
        ${aggregateId},
        ${aggregateVersion},
        ${eventSeq},
        ${dedupKey},
        ${canonicalJsonStringify(payload)}::jsonb,
        ${derivedPrevHash},
        ${eventHash},
        ${canonicalRecordedAt}::timestamptz
      )
      RETURNING "id"
    `;
  } catch (err: unknown) {
    const isConflict =
      (err && typeof err === "object" && (err as { code?: string }).code === "23505") ||
      (err instanceof Error && /duplicate key|violates unique constraint|23505/i.test(err.message));
    if (isConflict) {
      const existingDedup = await tx<{
        operationId: string;
        aggregateId: string;
        aggregateVersion: number;
        eventSeq: number;
        eventType: string;
        actorId: string;
        targetUserId: string;
        payload: unknown;
      }>`
        SELECT
          "operationId",
          "aggregateId",
          "aggregateVersion",
          "eventSeq",
          "eventType",
          "actorId",
          "targetUserId",
          "payload"
        FROM "social_ledger_events"
        WHERE "dedupKey" = ${dedupKey}
        LIMIT 1
      `;
      if (existingDedup.length > 0) {
        const row = existingDedup[0];
        const sameIdentity =
          row.operationId === operationId &&
          row.aggregateId === aggregateId &&
          Number(row.aggregateVersion) === aggregateVersion &&
          Number(row.eventSeq) === eventSeq &&
          row.eventType === eventType &&
          row.actorId === actorId &&
          row.targetUserId === targetUserId &&
          canonicalJsonStringify(parseJsonObjectColumn(row.payload)) ===
            canonicalJsonStringify(payload);

        if (!sameIdentity) {
          throw new SocialLedgerIntegrityError(
            `Colisão de dedupKey "${dedupKey}" com campos distintos.`,
          );
        }
        throw new SocialLedgerIntegrityError(
          `Evento duplicado com mesmo dedupKey "${dedupKey}" não pode ser re-inserido.`,
        );
      }
    }
    throw err;
  }

  const upsertedManifest = await tx<{ aggregateId: string }>`
    INSERT INTO "social_aggregate_manifests" (
      "aggregateId",
      "lastVersion",
      "lastEventSeq",
      "lastEventHash",
      "epochId",
      "updatedAt"
    ) VALUES (
      ${aggregateId},
      ${aggregateVersion},
      ${eventSeq},
      ${eventHash},
      ${epochId},
      ${recordedAtDb}
    )
    ON CONFLICT ("aggregateId") DO UPDATE SET
      "lastVersion" = EXCLUDED."lastVersion",
      "lastEventSeq" = EXCLUDED."lastEventSeq",
      "lastEventHash" = EXCLUDED."lastEventHash",
      "epochId" = EXCLUDED."epochId",
      "updatedAt" = EXCLUDED."updatedAt"
    WHERE "social_aggregate_manifests"."lastVersion" < EXCLUDED."lastVersion"
       OR (
         "social_aggregate_manifests"."lastVersion" = EXCLUDED."lastVersion"
         AND "social_aggregate_manifests"."lastEventSeq" < EXCLUDED."lastEventSeq"
       )
    RETURNING "aggregateId"
  `;

  if (upsertedManifest.length === 0) {
    throw new SocialLedgerIntegrityError(
      `Falha ao atualizar manifesto monotônico para "${aggregateId}".`,
    );
  }

  return {
    eventId: Number(inserted[0].id),
    eventHash,
    dedupKey,
    previousHash: derivedPrevHash,
    recordedAt: canonicalRecordedAt,
  };
}

export interface StoredLedgerEventRow {
  id: number;
  epochId: string;
  eventType: string;
  actorId: string;
  targetUserId: string;
  operationId: string;
  aggregateId: string;
  aggregateVersion: number;
  eventSeq: number;
  dedupKey: string;
  payload: unknown;
  previousHash: string;
  eventHash: string;
  recordedAt: string | Date;
}

export function verifyEventHash(event: {
  epochId: string;
  eventType: string;
  actorId: string;
  targetUserId: string;
  operationId: string;
  aggregateId: string;
  aggregateVersion: number;
  eventSeq: number;
  payload: unknown;
  previousHash: string;
  eventHash: string;
  recordedAt: string | Date;
}): boolean {
  try {
    const normalizedPayload = parseJsonObjectColumn(event.payload);
    const recomputed = computeEventHash({
      epochId: event.epochId,
      eventType: event.eventType,
      actorId: event.actorId,
      targetUserId: event.targetUserId,
      operationId: event.operationId,
      aggregateId: event.aggregateId,
      aggregateVersion: Number(event.aggregateVersion),
      eventSeq: Number(event.eventSeq),
      payload: normalizedPayload,
      recordedAt: event.recordedAt,
      previousHash: event.previousHash,
    });
    return recomputed === event.eventHash;
  } catch {
    return false;
  }
}

export interface AggregateVerificationResult {
  valid: boolean;
  aggregateId: string;
  eventCount: number;
  lastVersion: number;
  lastEventSeq: number | null;
  lastEventHash: string;
  errors: string[];
}

export async function verifyAggregateLedgerChain(
  sql: Sql,
  aggregateId: string,
): Promise<AggregateVerificationResult> {
  const cleanAgg = assertNonEmptyTrimmedUtf8String(
    aggregateId,
    "aggregateId",
    128,
  ).value;
  const errors: string[] = [];

  const [events, versionRows, manifestRows] = await Promise.all([
    sql<StoredLedgerEventRow>`
      SELECT
        "id",
        "epochId",
        "eventType",
        "actorId",
        "targetUserId",
        "operationId",
        "aggregateId",
        "aggregateVersion",
        "eventSeq",
        "dedupKey",
        "payload",
        "previousHash",
        "eventHash",
        to_char("recordedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "recordedAt"
      FROM "social_ledger_events"
      WHERE "aggregateId" = ${cleanAgg}
      ORDER BY "aggregateVersion" ASC, "eventSeq" ASC, "id" ASC
    `,
    sql<{ currentVersion: number }>`
      SELECT "currentVersion"
      FROM "social_aggregate_versions"
      WHERE "aggregateId" = ${cleanAgg}
      LIMIT 1
    `,
    sql<{
      lastVersion: number;
      lastEventSeq: number;
      lastEventHash: string;
      epochId: string;
    }>`
      SELECT "lastVersion", "lastEventSeq", "lastEventHash", "epochId"
      FROM "social_aggregate_manifests"
      WHERE "aggregateId" = ${cleanAgg}
      LIMIT 1
    `,
  ]);

  let expectedPrevHash = ZERO_HASH;
  let lastVersion = 0;
  let lastEventSeq: number | null = null;
  let lastEpochId = "";

  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    const ver = Number(ev.aggregateVersion);
    const seq = Number(ev.eventSeq);

    if (ev.previousHash !== expectedPrevHash) {
      errors.push(
        `Evento id=${ev.id} (${cleanAgg}): previousHash esperado ${expectedPrevHash}, encontrado ${ev.previousHash}.`,
      );
    }

    const strictlyMonotonic =
      ver > lastVersion ||
      (ver === lastVersion && lastEventSeq !== null && seq > lastEventSeq);
    if (!strictlyMonotonic) {
      errors.push(
        `Evento id=${ev.id} (${cleanAgg}): ordenação inválida (${ver}, ${seq}) após (${lastVersion}, ${lastEventSeq}).`,
      );
    }

    const expectedDedup = generateCanonicalDedupKey({
      operationId: ev.operationId,
      aggregateId: ev.aggregateId,
      aggregateVersion: ver,
      eventSeq: seq,
      eventType: ev.eventType,
    });
    if (ev.dedupKey !== expectedDedup) {
      errors.push(
        `Evento id=${ev.id} (${cleanAgg}): dedupKey divergente (esperado ${expectedDedup}, encontrado ${ev.dedupKey}).`,
      );
    }

    if (!verifyEventHash(ev)) {
      errors.push(
        `Evento id=${ev.id} (${cleanAgg}): eventHash inválido ou registro adulterado.`,
      );
    }

    expectedPrevHash = ev.eventHash;
    lastVersion = ver;
    lastEventSeq = seq;
    lastEpochId = ev.epochId;
  }

  const versionRow = versionRows[0];
  const manifestRow = manifestRows[0];

  if (events.length > 0) {
    if (!versionRow || Number(versionRow.currentVersion) < lastVersion) {
      errors.push(
        `Versão em social_aggregate_versions (${versionRow?.currentVersion ?? "ausente"}) menor que max aggregateVersion (${lastVersion}) para "${cleanAgg}".`,
      );
    }
    if (!manifestRow) {
      errors.push(
        `Manifesto ausente em social_aggregate_manifests para "${cleanAgg}".`,
      );
    } else {
      if (Number(manifestRow.lastVersion) !== lastVersion) {
        errors.push(
          `Manifesto lastVersion (${manifestRow.lastVersion}) != ${lastVersion} para "${cleanAgg}".`,
        );
      }
      if (Number(manifestRow.lastEventSeq) !== lastEventSeq) {
        errors.push(
          `Manifesto lastEventSeq (${manifestRow.lastEventSeq}) != ${lastEventSeq} para "${cleanAgg}".`,
        );
      }
      if (manifestRow.lastEventHash !== expectedPrevHash) {
        errors.push(
          `Manifesto lastEventHash (${manifestRow.lastEventHash}) != ${expectedPrevHash} para "${cleanAgg}".`,
        );
      }
      if (manifestRow.epochId !== lastEpochId) {
        errors.push(
          `Manifesto epochId (${manifestRow.epochId}) != ${lastEpochId} para "${cleanAgg}".`,
        );
      }
    }
  } else if (manifestRow) {
    errors.push(
      `Manifesto órfão encontrado sem eventos correspondentes para "${cleanAgg}".`,
    );
  }

  return {
    valid: errors.length === 0,
    aggregateId: cleanAgg,
    eventCount: events.length,
    lastVersion,
    lastEventSeq,
    lastEventHash: expectedPrevHash,
    errors,
  };
}

export async function verifyGlobalLedgerIntegrity(sql: Sql): Promise<{
  valid: boolean;
  totalAggregates: number;
  totalEvents: number;
  errors: string[];
  aggregates: AggregateVerificationResult[];
}> {
  const aggRows = await sql<{ aggregateId: string }>`
    SELECT DISTINCT "aggregateId" FROM "social_aggregate_versions"
    UNION
    SELECT DISTINCT "aggregateId" FROM "social_ledger_events"
    UNION
    SELECT DISTINCT "aggregateId" FROM "social_aggregate_manifests"
  `;

  const aggregateIds = sortAggregateIdsCanonical(
    aggRows.map((r) => r.aggregateId),
  );
  const aggregates: AggregateVerificationResult[] = [];
  const errors: string[] = [];
  let totalEvents = 0;

  for (const aggregateId of aggregateIds) {
    const res = await verifyAggregateLedgerChain(sql, aggregateId);
    aggregates.push(res);
    totalEvents += res.eventCount;
    errors.push(...res.errors);
  }

  return {
    valid: errors.length === 0,
    totalAggregates: aggregates.length,
    totalEvents,
    errors,
    aggregates,
  };
}

export interface SocialCheckpointRecord {
  checkpointId: number;
  epochId: string;
  rootHash: string;
  aggregateCount: number;
  maxEventId: number;
  createdAt: string | Date;
}

export async function createSocialCheckpointInTx(
  tx: Sql,
  params: { epochId?: string } = {},
): Promise<SocialCheckpointRecord> {
  const epochId = await resolveActiveSocialEpochIdInTx(tx, params.epochId);

  const [manifests, maxIdRows] = await Promise.all([
    tx<SocialAggregateManifestInput>`
      SELECT
        "aggregateId",
        "lastVersion",
        "lastEventSeq",
        "lastEventHash",
        "epochId"
      FROM "social_aggregate_manifests"
    `,
    tx<{ maxEventId: string | number }>`
      SELECT coalesce(MAX("id"), 0)::bigint AS "maxEventId"
      FROM "social_ledger_events"
    `,
  ]);

  const normalizedManifests = manifests.map((m) => ({
    aggregateId: m.aggregateId,
    lastVersion: Number(m.lastVersion),
    lastEventSeq: Number(m.lastEventSeq),
    lastEventHash: m.lastEventHash,
    epochId: m.epochId,
  }));

  const rootHash = computeManifestsMerkleRoot(normalizedManifests);
  const aggregateCount = normalizedManifests.length;
  const maxEventId = Number(maxIdRows[0]?.maxEventId ?? 0);

  const inserted = await tx<SocialCheckpointRecord>`
    INSERT INTO "social_checkpoints" (
      "epochId",
      "rootHash",
      "aggregateCount",
      "maxEventId",
      "createdAt"
    ) VALUES (
      ${epochId},
      ${rootHash},
      ${aggregateCount},
      ${maxEventId},
      clock_timestamp()
    )
    RETURNING
      "checkpointId",
      "epochId",
      "rootHash",
      "aggregateCount",
      "maxEventId",
      "createdAt"
  `;

  return {
    ...inserted[0],
    checkpointId: Number(inserted[0].checkpointId),
    aggregateCount: Number(inserted[0].aggregateCount),
    maxEventId: Number(inserted[0].maxEventId),
  };
}

export async function verifySocialCheckpoint(
  sql: Sql,
  checkpointId: number,
): Promise<{
  valid: boolean;
  matchesCurrentState: boolean;
  externalAnchorVerified: false;
  note: string;
  checkpoint: SocialCheckpointRecord | null;
  recomputedRootHash: string | null;
  errors: string[];
}> {
  const id = assertSafeIntegerRange(
    checkpointId,
    "checkpointId",
    1,
    Number.MAX_SAFE_INTEGER,
  );
  const cpRows = await sql<SocialCheckpointRecord>`
    SELECT
      "checkpointId",
      "epochId",
      "rootHash",
      "aggregateCount",
      "maxEventId",
      "createdAt"
    FROM "social_checkpoints"
    WHERE "checkpointId" = ${id}
    LIMIT 1
  `;

  const cp = cpRows[0];
  if (!cp) {
    return {
      valid: false,
      matchesCurrentState: false,
      externalAnchorVerified: false,
      note: "Checkpoint não encontrado; sem âncora externa.",
      checkpoint: null,
      recomputedRootHash: null,
      errors: [`Checkpoint ${id} não encontrado.`],
    };
  }

  const maxEventId = Number(cp.maxEventId);
  const eventsUpToCheckpoint = await sql<{
    aggregateId: string;
    aggregateVersion: number;
    eventSeq: number;
    eventHash: string;
    epochId: string;
  }>`
    SELECT DISTINCT ON ("aggregateId")
      "aggregateId",
      "aggregateVersion",
      "eventSeq",
      "eventHash",
      "epochId"
    FROM "social_ledger_events"
    WHERE "id" <= ${maxEventId}
    ORDER BY "aggregateId" ASC, "aggregateVersion" DESC, "eventSeq" DESC
  `;

  const snapshotManifests: SocialAggregateManifestInput[] =
    eventsUpToCheckpoint.map((e) => ({
      aggregateId: e.aggregateId,
      lastVersion: Number(e.aggregateVersion),
      lastEventSeq: Number(e.eventSeq),
      lastEventHash: e.eventHash,
      epochId: e.epochId,
    }));

  const recomputedRootHash = computeManifestsMerkleRoot(snapshotManifests);
  const errors: string[] = [];

  if (recomputedRootHash !== cp.rootHash) {
    errors.push(
      `rootHash divergente no checkpoint ${id}: armazenado=${cp.rootHash}, recomputado=${recomputedRootHash}.`,
    );
  }
  if (snapshotManifests.length !== Number(cp.aggregateCount)) {
    errors.push(
      `aggregateCount divergente no checkpoint ${id}: armazenado=${cp.aggregateCount}, observado=${snapshotManifests.length}.`,
    );
  }

  const currentMaxRows = await sql<{ maxId: string | number }>`
    SELECT coalesce(MAX("id"), 0)::bigint AS "maxId"
    FROM "social_ledger_events"
  `;
  const currentMaxId = Number(currentMaxRows[0]?.maxId ?? 0);

  return {
    valid: errors.length === 0,
    matchesCurrentState: errors.length === 0 && currentMaxId === maxEventId,
    externalAnchorVerified: false,
    note: "Verificação interna ao banco SOCIAL concluída; sem âncora externa WORM/KMS configurada nesta etapa.",
    checkpoint: {
      ...cp,
      checkpointId: Number(cp.checkpointId),
      aggregateCount: Number(cp.aggregateCount),
      maxEventId,
    },
    recomputedRootHash,
    errors,
  };
}
