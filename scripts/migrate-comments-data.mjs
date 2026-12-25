#!/usr/bin/env node

/**
 * Hikari Principal — Script de Migração Segura e Idempotente de Comentários (CORE -> COMMENTS).
 *
 * VALIDAÇÃO DEFINITIVA DE IDENTIDADE DOS PROJETOS NEON (API v2):
 * 1. Integração com a API oficial do Neon (https://console.neon.tech/api/v2):
 *    - CORE (DATABASE_URL): autenticado exclusivamente com NEON_API_KEY_CORE e NEON_ORG_ID_CORE.
 *    - COMMENTS (DATABASE_URL_COMMENTS): autenticado exclusivamente com NEON_API_KEY e NEON_ORG_ID.
 * 2. Paginação robusta tratada na listagem de projetos (`cursor` / `limit`).
 * 3. Resolução real de cada Endpoint ID extraído de DATABASE_URL e DATABASE_URL_COMMENTS para:
 *    - endpoint_id
 *    - project_id
 *    - branch_id
 * 4. Validação de isolamento estrita:
 *    - Mesmo project_id -> Aborto imediato (BLOQUEIO DE ISOLAMENTO).
 *    - Endpoints desconhecidos, API indisponível, resposta incompleta, HTTP 401/403, timeout ou erro de rede -> Aborto imediato.
 *    - Zero fallback silencioso entre credenciais ou bancos.
 */

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";

export const COMMENTS_DATA_MIGRATION_LOCK_ID = 884192038473;

export class CommentsMigrationError extends Error {
  constructor(message) {
    super(message);
    this.name = "CommentsMigrationError";
  }
}

export function sanitizeErrorMessage(raw, secrets = []) {
  if (!raw) return "Erro desconhecido";
  let message = typeof raw === "string" ? raw : raw.message || String(raw);

  for (const secret of secrets) {
    if (typeof secret === "string" && secret.trim()) {
      message = message.split(secret.trim()).join("***");
    }
  }

  return message
    .replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, "postgres://***")
    .replace(/https?:\/\/[^\s'"]+/gi, "https://***")
    .replace(/(password\s*=\s*)[^\s;&'"]+/gi, "$1***")
    .replace(/(token\s*=\s*)[^\s;&'"]+/gi, "$1***")
    .replace(/(api[_-]?key\s*=\s*)[^\s;&'"]+/gi, "$1***")
    .replace(/(org[_-]?id\s*=\s*)[^\s;&'"]+/gi, "$1***")
    .replace(/(Bearer\s+)[a-zA-Z0-9_\-.]+/gi, "$1***")
    .replace(/\bnapi_[a-zA-Z0-9_\-.]+\b/g, "***")
    .slice(0, 500);
}

/**
 * 1. normalizeConnection(): extração e validação de hostname, endpoint ID e nome do banco.
 */
export function extractNeonEndpointId(hostname) {
  if (typeof hostname !== "string" || !hostname.trim()) {
    return null;
  }
  const host = hostname.trim().toLowerCase();
  const labels = host.split(".");
  if (labels.length < 3) {
    return null;
  }
  if (labels[labels.length - 2] !== "neon" || labels[labels.length - 1] !== "tech") {
    return null;
  }
  for (const lbl of labels) {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(lbl)) {
      return null;
    }
  }

  let endpointId = labels[0];
  if (endpointId.endsWith("-pooler")) {
    endpointId = endpointId.slice(0, -"-pooler".length);
  }
  if (!/^ep-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(endpointId)) {
    return null;
  }
  return endpointId;
}

function normalizeConnection(rawUrl, label) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    throw new CommentsMigrationError(`BLOQUEIO: ${label} ausente ou inválida.`);
  }
  const trimmed = rawUrl.trim();
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new CommentsMigrationError(`BLOQUEIO: ${label} não é uma URL PostgreSQL válida.`);
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new CommentsMigrationError(`BLOQUEIO: ${label} deve usar protocolo postgres://.`);
  }

  const hostname = parsed.hostname.toLowerCase();
  const endpointId = extractNeonEndpointId(hostname);
  const rawPath = parsed.pathname.replace(/^\/+/, "");
  if (!rawPath || rawPath.includes("/")) {
    throw new CommentsMigrationError(`BLOQUEIO: Nome do banco de dados inválido ou ausente em ${label}.`);
  }
  let databaseName;
  try {
    databaseName = decodeURIComponent(rawPath).trim().toLowerCase();
  } catch {
    throw new CommentsMigrationError(`BLOQUEIO: Nome do banco de dados inválido em ${label}.`);
  }

  if (!endpointId) {
    throw new CommentsMigrationError(`BLOQUEIO: Hostname Neon inválido ou Endpoint ID não pôde ser extraído de ${label}.`);
  }
  if (!databaseName) {
    throw new CommentsMigrationError(`BLOQUEIO: Nome do banco de dados não pôde ser extraído de ${label}.`);
  }

  return {
    trimmed,
    hostname,
    endpointId,
    databaseName,
    signature: `${endpointId}/${databaseName}`,
  };
}

export function validateCommentsMigrationConnections({ coreUrl, commentsUrl }) {
  const core = normalizeConnection(coreUrl, "DATABASE_URL (CORE)");
  const comments = normalizeConnection(commentsUrl, "DATABASE_URL_COMMENTS (COMMENTS)");

  if (core.trimmed === comments.trimmed) {
    throw new CommentsMigrationError(
      "BLOQUEIO DE ISOLAMENTO: CORE e COMMENTS utilizam exatamente a mesma string de conexão."
    );
  }

  if (core.signature === comments.signature) {
    throw new CommentsMigrationError(
      "BLOQUEIO DE ISOLAMENTO: CORE e COMMENTS apontam para o mesmo Endpoint ID do Neon e para o mesmo banco de dados."
    );
  }

  return { coreUrl: core.trimmed, commentsUrl: comments.trimmed, core, comments };
}

const NEON_API_BASE_URL = "https://console.neon.tech/api/v2";
const NEON_DEFAULT_TIMEOUT_MS = 10_000;
const NEON_MAX_PROJECT_PAGES = 50;
const NEON_PROJECTS_PAGE_LIMIT = 100;

function createTimeoutSignal(timeoutMs) {
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new CommentsMigrationError("BLOQUEIO: Timeout da API Neon inválido.");
  }

  const controller = new AbortController();
  const timeoutError = new Error("Neon API timeout");
  timeoutError.name = "TimeoutError";

  const timer = setTimeout(() => {
    controller.abort(timeoutError);
  }, timeoutMs);

  return {
    signal: controller.signal,
    cleanup: () => clearTimeout(timer),
  };
}

function raceWithSignal(promise, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      const abortErr = new Error("Neon API timeout");
      abortErr.name = "TimeoutError";
      reject(signal.reason || abortErr);
      return;
    }

    const onAbort = () => {
      const abortErr = new Error("Neon API timeout");
      abortErr.name = "TimeoutError";
      reject(signal.reason || abortErr);
    };

    signal.addEventListener("abort", onAbort, { once: true });

    Promise.resolve(promise).then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      }
    );
  });
}

async function fetchNeonJson(url, apiKey, fetchImpl, timeoutMs, stageLabel, context = {}) {
  const { targetLabel = "", apiKeyName = "NEON_API_KEY", orgIdName = "NEON_ORG_ID" } = context;
  const scopePrefix = targetLabel ? ` (${targetLabel})` : "";
  const { signal, cleanup } = createTimeoutSignal(timeoutMs);
  try {
    let response;
    try {
      response = await raceWithSignal(
        Promise.resolve().then(() =>
          fetchImpl(url, {
            signal,
            headers: {
              Authorization: `Bearer ${apiKey.trim()}`,
              Accept: "application/json",
            },
          })
        ),
        signal
      );
    } catch (err) {
      if (signal.aborted || err?.name === "TimeoutError" || err?.name === "AbortError") {
        throw new CommentsMigrationError(`FALHA DE API NEON${scopePrefix}: Timeout na etapa '${stageLabel}'.`);
      }
      throw new CommentsMigrationError(`FALHA DE API NEON${scopePrefix}: Falha de rede na etapa '${stageLabel}'.`);
    }

    if (!response || typeof response.ok !== "boolean") {
      throw new CommentsMigrationError(`FALHA DE API NEON${scopePrefix}: Resposta HTTP inválida na etapa '${stageLabel}'.`);
    }

    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        throw new CommentsMigrationError(
          `FALHA DE API NEON${scopePrefix}: Autenticação inválida ou sem permissão na etapa '${stageLabel}' (HTTP ${response.status}). Verifique ${apiKeyName} e ${orgIdName}.`
        );
      }
      if (response.status === 400 && stageLabel === "listagem de projetos") {
        throw new CommentsMigrationError(
          `FALHA DE API NEON${scopePrefix}: Erro HTTP 400 na etapa '${stageLabel}'. Verifique a organização configurada em ${orgIdName} para ${apiKeyName}.`
        );
      }
      throw new CommentsMigrationError(
        `FALHA DE API NEON${scopePrefix}: Erro HTTP ${response.status} na etapa '${stageLabel}'.`
      );
    }

    try {
      return await raceWithSignal(
        Promise.resolve().then(() => response.json()),
        signal
      );
    } catch (err) {
      if (signal.aborted || err?.name === "TimeoutError" || err?.name === "AbortError") {
        throw new CommentsMigrationError(
          `FALHA DE API NEON${scopePrefix}: Timeout ao ler resposta JSON na etapa '${stageLabel}'.`
        );
      }
      throw new CommentsMigrationError(
        `FALHA DE API NEON${scopePrefix}: Resposta JSON inválida na etapa '${stageLabel}'.`
      );
    }
  } finally {
    cleanup();
  }
}

/**
 * 2. resolveNeonEndpointIdentity(): implementação integral da consulta à API Neon (com paginação e validações estritas).
 */
export async function resolveNeonEndpointIdentity(
  endpointId,
  apiKey,
  fetchImpl = fetch,
  options = {}
) {
  const targetLabel =
    typeof options?.targetLabel === "string" && options.targetLabel.trim()
      ? options.targetLabel.trim()
      : "";
  const apiKeyName =
    typeof options?.apiKeyName === "string" && options.apiKeyName.trim()
      ? options.apiKeyName.trim()
      : "NEON_API_KEY";
  const orgIdName =
    typeof options?.orgIdName === "string" && options.orgIdName.trim()
      ? options.orgIdName.trim()
      : "NEON_ORG_ID";
  const scopePrefix = targetLabel ? ` (${targetLabel})` : "";

  if (!apiKey || typeof apiKey !== "string" || !apiKey.trim()) {
    throw new CommentsMigrationError(
      `BLOQUEIO${scopePrefix}: Variável/Secret ${apiKeyName} ausente ou inválida na autenticação.`
    );
  }
  const rawOrgId = options?.orgId !== undefined ? options.orgId : process.env[orgIdName];
  if (!rawOrgId || typeof rawOrgId !== "string" || !rawOrgId.trim()) {
    throw new CommentsMigrationError(
      `BLOQUEIO${scopePrefix}: Variável/Secret ${orgIdName} ausente ou inválida na definição da organização.`
    );
  }
  if (!endpointId || typeof endpointId !== "string" || !endpointId.trim()) {
    throw new CommentsMigrationError(
      `BLOQUEIO${scopePrefix}: Endpoint ID do Neon não pôde ser extraído da URL.`
    );
  }

  const cleanEndpointId = endpointId.trim();
  const cleanOrgId = rawOrgId.trim();
  if (cleanOrgId === apiKey.trim() || /^postgres(?:ql)?:\/\//i.test(cleanOrgId)) {
    throw new CommentsMigrationError(`BLOQUEIO${scopePrefix}: ${orgIdName} inválido na definição da organização.`);
  }
  const timeoutMs = typeof options?.timeoutMs === "number" ? options.timeoutMs : NEON_DEFAULT_TIMEOUT_MS;
  const maxPages = typeof options?.maxPages === "number" ? options.maxPages : NEON_MAX_PROJECT_PAGES;
  const apiContext = { targetLabel, apiKeyName, orgIdName };

  const projects = [];
  let cursor = null;
  let pageCount = 0;
  const seenCursors = new Set();

  try {
    do {
      pageCount += 1;
      if (pageCount > maxPages) {
        throw new CommentsMigrationError(
          `FALHA DE API NEON${scopePrefix}: Limite máximo de páginas (${maxPages}) atingido na listagem de projetos.`
        );
      }

      const url = new URL(`${NEON_API_BASE_URL}/projects`);
      url.searchParams.set("org_id", cleanOrgId);
      if (cursor) {
        url.searchParams.set("cursor", cursor);
      }
      url.searchParams.set("limit", String(NEON_PROJECTS_PAGE_LIMIT));

      const data = await fetchNeonJson(
        url.toString(),
        apiKey,
        fetchImpl,
        timeoutMs,
        "listagem de projetos",
        apiContext
      );

      if (!data || typeof data !== "object" || Array.isArray(data)) {
        throw new CommentsMigrationError(
          `FALHA DE API NEON${scopePrefix}: Resposta incompleta ou estrutura inválida na listagem de projetos.`
        );
      }

      const batch = data.projects;
      if (!Array.isArray(batch)) {
        throw new CommentsMigrationError(
          `FALHA DE API NEON${scopePrefix}: Resposta incompleta na listagem de projetos (projetos ausentes ou estrutura inválida).`
        );
      }

      if (
        data.pagination !== undefined &&
        data.pagination !== null &&
        (typeof data.pagination !== "object" || Array.isArray(data.pagination))
      ) {
        throw new CommentsMigrationError(
          `FALHA DE API NEON${scopePrefix}: Estrutura de paginação inválida retornada pela API na listagem de projetos.`
        );
      }

      const rawCursor = data.pagination?.cursor;
      if (rawCursor !== undefined && rawCursor !== null && typeof rawCursor !== "string") {
        throw new CommentsMigrationError(
          `FALHA DE API NEON${scopePrefix}: Cursor de paginação inválido retornado na listagem de projetos.`
        );
      }

      if (batch.length === 0) {
        cursor = null;
        break;
      }

      for (const p of batch) {
        if (!p || typeof p !== "object" || typeof p.id !== "string" || !p.id.trim()) {
          throw new CommentsMigrationError(
            `FALHA DE API NEON${scopePrefix}: Projeto sem identificador 'id' válido retornado na listagem de projetos.`
          );
        }
        projects.push(p);
      }

      const cleanCursor = typeof rawCursor === "string" ? rawCursor.trim() : "";
      if (!cleanCursor) {
        if (batch.length >= NEON_PROJECTS_PAGE_LIMIT) {
          throw new CommentsMigrationError(
            `FALHA DE API NEON${scopePrefix}: Paginação incompleta ou ambígua — página com ${batch.length} projetos (limite ${NEON_PROJECTS_PAGE_LIMIT}) retornada sem cursor para continuar a listagem.`
          );
        }
        cursor = null;
      } else {
        if (seenCursors.has(cleanCursor)) {
          throw new CommentsMigrationError(
            `FALHA DE API NEON${scopePrefix}: Cursor repetido detectado na paginação de projetos (possível loop infinito).`
          );
        }
        seenCursors.add(cleanCursor);
        cursor = cleanCursor;
      }
    } while (cursor);
  } catch (err) {
    if (err instanceof CommentsMigrationError) throw err;
    throw new CommentsMigrationError(`FALHA DE API NEON${scopePrefix}: Erro inesperado na listagem de projetos.`);
  }

  let matchedEndpoint = null;
  const allSeenEndpointIds = new Set();

  for (const project of projects) {
    const projectId = project.id.trim();
    const epUrl = `${NEON_API_BASE_URL}/projects/${encodeURIComponent(projectId)}/endpoints`;
    const epData = await fetchNeonJson(
      epUrl,
      apiKey,
      fetchImpl,
      timeoutMs,
      `consulta de endpoints do projeto '${projectId}'`,
      apiContext
    );

    const endpoints = epData?.endpoints;
    if (!Array.isArray(endpoints)) {
      throw new CommentsMigrationError(
        `FALHA DE API NEON${scopePrefix}: Resposta incompleta ou inválida na localização do endpoint para o projeto '${projectId}'.`
      );
    }

    for (const ep of endpoints) {
      if (!ep || typeof ep !== "object") {
        throw new CommentsMigrationError(
          `FALHA DE API NEON${scopePrefix}: Registro de endpoint inválido retornado no projeto '${projectId}'.`
        );
      }

      const epId = typeof ep.id === "string" ? ep.id.trim() : "";
      const epProjectId = typeof ep.project_id === "string" ? ep.project_id.trim() : "";
      const epBranchId = typeof ep.branch_id === "string" ? ep.branch_id.trim() : "";

      if (!epId || !epProjectId || !epBranchId) {
        throw new CommentsMigrationError(
          `FALHA DE API NEON${scopePrefix}: Campos obrigatórios ('endpoint_id', 'project_id', 'branch_id') ausentes ou vazios no endpoint do projeto '${projectId}'.`
        );
      }

      if (epProjectId !== projectId) {
        throw new CommentsMigrationError(
          `FALHA DE API NEON${scopePrefix}: Endpoint '${epId}' associado ao projeto errado (esperado '${projectId}', recebido '${epProjectId}').`
        );
      }

      if (allSeenEndpointIds.has(epId)) {
        throw new CommentsMigrationError(
          `FALHA DE API NEON${scopePrefix}: Endpoint ID '${epId}' duplicado ou ambíguo entre múltiplos registros.`
        );
      }
      allSeenEndpointIds.add(epId);

      if (epId === cleanEndpointId) {
        matchedEndpoint = {
          endpointId: epId,
          projectId: epProjectId,
          branchId: epBranchId,
        };
      }
    }
  }

  if (!matchedEndpoint) {
    throw new CommentsMigrationError(
      `FALHA DE API NEON${scopePrefix}: Localização do endpoint falhou — Endpoint ID '${cleanEndpointId}' não foi encontrado nos projetos acessíveis por ${apiKeyName} na organização configurada (${orgIdName}).`
    );
  }

  return matchedEndpoint;
}

export async function inspectDatabaseIdentity(client, expectedDatabaseName, targetLabel = "BANCO") {
  let res;
  try {
    res = await client.query(`SELECT current_database() AS db_name;`);
  } catch {
    throw new CommentsMigrationError(
      `FALHA DE IDENTIDADE (${targetLabel}): Não foi possível executar a consulta de inspeção current_database() no banco de dados.`
    );
  }

  const row = res?.rows?.[0];
  if (!row || typeof row.db_name !== "string" || !row.db_name.trim()) {
    throw new CommentsMigrationError(
      `FALHA DE IDENTIDADE (${targetLabel}): Identificador obrigatório 'current_database()' ausente ou inválido.`
    );
  }

  const dbName = row.db_name.trim().toLowerCase();
  const expected =
    typeof expectedDatabaseName === "string" ? expectedDatabaseName.trim().toLowerCase() : "";

  if (!expected) {
    throw new CommentsMigrationError(
      `FALHA DE IDENTIDADE (${targetLabel}): Nome lógico do banco esperado não pôde ser extraído da URL de conexão.`
    );
  }

  if (dbName !== expected) {
    throw new CommentsMigrationError(
      `BLOQUEIO DE IDENTIDADE (${targetLabel}): O banco conectado ('${dbName}') diverge do banco especificado na connection string ('${expected}').`
    );
  }

  return {
    dbName,
    expectedDatabaseName: expected,
  };
}

function validateNeonCredentialsPair({ apiKey, orgId, targetLabel, apiKeyName, orgIdName, disallowedValues = [] }) {
  if (!apiKey || typeof apiKey !== "string" || !apiKey.trim()) {
    throw new CommentsMigrationError(
      `BLOQUEIO (${targetLabel}): Variável/Secret ${apiKeyName} ausente ou inválida na autenticação.`
    );
  }
  const cleanApiKey = apiKey.trim();
  if (/^postgres(?:ql)?:\/\//i.test(cleanApiKey) || disallowedValues.includes(cleanApiKey)) {
    throw new CommentsMigrationError(
      `BLOQUEIO (${targetLabel}): ${apiKeyName} inválido na autenticação; não é permitido reutilizar connection strings.`
    );
  }

  if (!orgId || typeof orgId !== "string" || !orgId.trim()) {
    throw new CommentsMigrationError(
      `BLOQUEIO (${targetLabel}): Variável/Secret ${orgIdName} ausente ou inválida na definição da organização.`
    );
  }
  const cleanOrgId = orgId.trim();
  if (
    cleanOrgId === cleanApiKey ||
    /^postgres(?:ql)?:\/\//i.test(cleanOrgId) ||
    disallowedValues.includes(cleanOrgId)
  ) {
    throw new CommentsMigrationError(
      `BLOQUEIO (${targetLabel}): ${orgIdName} inválido na definição da organização; não é permitido reutilizar connection strings ou API keys.`
    );
  }

  return { cleanApiKey, cleanOrgId };
}

/**
 * 3. verifyDistinctDatabaseIdentities(): implementação integral da comparação CORE × COMMENTS.
 */
export async function verifyDistinctDatabaseIdentities({
  coreConn,
  commentsConn,
  coreClient,
  commentsClient,
  coreApiKey = process.env.NEON_API_KEY_CORE,
  coreOrgId = process.env.NEON_ORG_ID_CORE,
  commentsApiKey,
  commentsOrgId,
  apiKey = process.env.NEON_API_KEY,
  orgId = process.env.NEON_ORG_ID,
  fetchImpl = fetch,
  timeoutMs,
  maxPages,
}) {
  const effectiveCommentsApiKey = commentsApiKey !== undefined ? commentsApiKey : apiKey;
  const effectiveCommentsOrgId = commentsOrgId !== undefined ? commentsOrgId : orgId;

  const coreCreds = validateNeonCredentialsPair({
    apiKey: coreApiKey,
    orgId: coreOrgId,
    targetLabel: "CORE",
    apiKeyName: "NEON_API_KEY_CORE",
    orgIdName: "NEON_ORG_ID_CORE",
  });

  const commentsCreds = validateNeonCredentialsPair({
    apiKey: effectiveCommentsApiKey,
    orgId: effectiveCommentsOrgId,
    targetLabel: "COMMENTS",
    apiKeyName: "NEON_API_KEY",
    orgIdName: "NEON_ORG_ID",
  });

  if (coreCreds.cleanOrgId === commentsCreds.cleanApiKey) {
    throw new CommentsMigrationError(
      "BLOQUEIO (CORE): NEON_ORG_ID_CORE inválido na definição da organização."
    );
  }
  if (commentsCreds.cleanOrgId === coreCreds.cleanApiKey) {
    throw new CommentsMigrationError(
      "BLOQUEIO (COMMENTS): NEON_ORG_ID inválido na definição da organização."
    );
  }

  const coreNeon = await resolveNeonEndpointIdentity(coreConn.endpointId, coreCreds.cleanApiKey, fetchImpl, {
    orgId: coreCreds.cleanOrgId,
    timeoutMs,
    maxPages,
    targetLabel: "CORE",
    apiKeyName: "NEON_API_KEY_CORE",
    orgIdName: "NEON_ORG_ID_CORE",
  });
  const commentsNeon = await resolveNeonEndpointIdentity(
    commentsConn.endpointId,
    commentsCreds.cleanApiKey,
    fetchImpl,
    {
      orgId: commentsCreds.cleanOrgId,
      timeoutMs,
      maxPages,
      targetLabel: "COMMENTS",
      apiKeyName: "NEON_API_KEY",
      orgIdName: "NEON_ORG_ID",
    }
  );

  if (coreNeon.projectId === commentsNeon.projectId) {
    throw new CommentsMigrationError(
      "BLOQUEIO DE ISOLAMENTO EFETIVO: CORE e COMMENTS pertencem ao mesmo projeto Neon (project_id idêntico). A migração requer projetos Neon distintos."
    );
  }

  if (coreClient && commentsClient) {
    const coreDb = await inspectDatabaseIdentity(coreClient, coreConn.databaseName, "CORE");
    const commentsDb = await inspectDatabaseIdentity(commentsClient, commentsConn.databaseName, "COMMENTS");

    if (!coreDb.dbName || !commentsDb.dbName) {
      throw new CommentsMigrationError(
        "FALHA DE IDENTIDADE: Nome lógico do banco não pôde ser determinado."
      );
    }
  }

  return { coreNeon, commentsNeon };
}

const OID_TIMESTAMP = 1114;
const OID_TIMESTAMPTZ = 1184;
const COMMENT_DOMAIN_TABLES = ["comment", "comment_like", "comment_report", "comment_typing"];

function createTimestampPreservingPgTypes() {
  return {
    getTypeParser(oid, format = "text") {
      if (format === "text" && (oid === OID_TIMESTAMP || oid === OID_TIMESTAMPTZ)) {
        return (val) => val;
      }
      return pg.types.getTypeParser(oid, format);
    },
  };
}

function normalizeNullableString(value) {
  if (value === null || value === undefined) return null;
  return String(value);
}

/**
 * Política determinística de timestamps (precisão integral de microssegundos):
 * - Valores PostgreSQL não são convertidos para Date em leitura, comparação ou transporte.
 * - `timestamptz` é normalizado em UTC via `AT TIME ZONE 'UTC'` preservando os 6 dígitos fracionários (`US`).
 * - `timestamp without time zone` no CORE é interpretado explicitamente segundo a política UTC (+00:00),
 *   sem depender do timezone local do runner, do servidor ou do sistema operacional.
 * - Qualquer string ambígua, inválida, fora do calendário ou sem fuso quando `naivePolicy === "reject"` aborta.
 */
export function parseTimestampToUtcMicros(value, fieldLabel, options = {}) {
  const {
    allowNull = false,
    naivePolicy = "utc",
    rejectDate = false,
  } = options;

  if (value === null || value === undefined) {
    if (allowNull) return null;
    throw new CommentsMigrationError(
      `FALHA DE INTEGRIDADE: Timestamp obrigatório ausente no campo '${fieldLabel}'.`
    );
  }

  if (value instanceof Date) {
    if (rejectDate) {
      throw new CommentsMigrationError(
        `FALHA DE INTEGRIDADE: Timestamp '${fieldLabel}' recebido como Date com possível perda de microssegundos.`
      );
    }
    const ms = value.getTime();
    if (!Number.isFinite(ms)) {
      throw new CommentsMigrationError(
        `FALHA DE INTEGRIDADE: Timestamp inválido encontrado no campo '${fieldLabel}'.`
      );
    }
    return BigInt(ms) * 1000n;
  }

  if (typeof value !== "string") {
    throw new CommentsMigrationError(
      `FALHA DE INTEGRIDADE: Tipo de timestamp inválido no campo '${fieldLabel}'.`
    );
  }

  const trimmed = value.trim();
  if (!trimmed) {
    if (allowNull) return null;
    throw new CommentsMigrationError(
      `FALHA DE INTEGRIDADE: Timestamp vazio encontrado no campo '${fieldLabel}'.`
    );
  }

  const match = trimmed.match(
    /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|z|[+-]\d{2}(?::?\d{2}(?::?\d{2})?)?)?$/
  );
  if (!match) {
    throw new CommentsMigrationError(
      `FALHA DE INTEGRIDADE: Formato de timestamp inválido ou ambíguo no campo '${fieldLabel}'.`
    );
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const rawFrac = match[7] || "";
  const tzPart = match[8] || "";

  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    throw new CommentsMigrationError(
      `FALHA DE INTEGRIDADE: Componentes de data/hora inválidos no campo '${fieldLabel}'.`
    );
  }

  const probe = new Date(Date.UTC(year, month - 1, day, hour, minute, second, 0));
  if (
    Number.isNaN(probe.getTime()) ||
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day ||
    probe.getUTCHours() !== hour ||
    probe.getUTCMinutes() !== minute ||
    probe.getUTCSeconds() !== second
  ) {
    throw new CommentsMigrationError(
      `FALHA DE INTEGRIDADE: Data inexistente no campo '${fieldLabel}'.`
    );
  }

  if (rawFrac.length > 6 && !/^0+$/.test(rawFrac.slice(6))) {
    throw new CommentsMigrationError(
      `FALHA DE INTEGRIDADE: Precisão sub-microssegundo não suportada sem perda no campo '${fieldLabel}'.`
    );
  }

  const micros = BigInt(rawFrac.slice(0, 6).padEnd(6, "0"));

  let offsetMicros = 0n;
  if (!tzPart) {
    if (naivePolicy === "reject") {
      throw new CommentsMigrationError(
        `FALHA DE INTEGRIDADE: Timestamp sem fuso horário no campo '${fieldLabel}' não permite determinar o instante UTC com segurança.`
      );
    }
    offsetMicros = 0n;
  } else if (tzPart !== "Z" && tzPart !== "z") {
    const tzSign = tzPart[0] === "-" ? -1n : 1n;
    const tzDigits = tzPart.slice(1).replace(/:/g, "");
    const tzHours = Number(tzDigits.slice(0, 2));
    const tzMins = tzDigits.length >= 4 ? Number(tzDigits.slice(2, 4)) : 0;
    const tzSecs = tzDigits.length === 6 ? Number(tzDigits.slice(4, 6)) : 0;
    if (tzHours > 23 || tzMins > 59 || tzSecs > 59) {
      throw new CommentsMigrationError(
        `FALHA DE INTEGRIDADE: Deslocamento de fuso horário inválido no campo '${fieldLabel}'.`
      );
    }
    offsetMicros =
      tzSign * (BigInt(tzHours) * 3600n + BigInt(tzMins) * 60n + BigInt(tzSecs)) * 1_000_000n;
  }

  const baseMs = BigInt(Date.UTC(year, month - 1, day, hour, minute, second, 0));
  return baseMs * 1_000n + micros - offsetMicros;
}

export function formatUtcMicrosIso(epochMicros) {
  if (epochMicros === null || epochMicros === undefined) return null;
  const totalMs =
    epochMicros >= 0n ? epochMicros / 1000n : (epochMicros - 999n) / 1000n;
  const subMicros = Number(epochMicros - totalMs * 1000n);
  const d = new Date(Number(totalMs));
  if (Number.isNaN(d.getTime())) {
    throw new CommentsMigrationError("FALHA DE INTEGRIDADE: Instante UTC fora do intervalo representável.");
  }
  const isoMs = d.toISOString();
  const subStr = String(subMicros).padStart(3, "0");
  return `${isoMs.slice(0, -1)}${subStr}Z`;
}

export function normalizeTimestampUtcIso(value, fieldLabel, options = {}) {
  const micros = parseTimestampToUtcMicros(value, fieldLabel, options);
  return micros === null ? null : formatUtcMicrosIso(micros);
}

function compareCommentsDeterministic(a, b) {
  const timeA = parseTimestampToUtcMicros(a?.createdAt, "comment.createdAt", { allowNull: true }) ?? 0n;
  const timeB = parseTimestampToUtcMicros(b?.createdAt, "comment.createdAt", { allowNull: true }) ?? 0n;
  if (timeA < timeB) return -1;
  if (timeA > timeB) return 1;
  const idA = typeof a?.id === "string" ? a.id : "";
  const idB = typeof b?.id === "string" ? b.id : "";
  if (idA < idB) return -1;
  if (idA > idB) return 1;
  return 0;
}

export function sortCommentsTopologically(commentRows) {
  if (!Array.isArray(commentRows)) {
    throw new CommentsMigrationError("FALHA DE INTEGRIDADE: Lista de comentários de origem inválida.");
  }

  const byId = new Map();
  for (const row of commentRows) {
    if (!row || typeof row !== "object" || typeof row.id !== "string" || !row.id.trim()) {
      throw new CommentsMigrationError("FALHA DE INTEGRIDADE: Comentário sem identificador 'id' válido.");
    }
    if (byId.has(row.id)) {
      throw new CommentsMigrationError(
        `FALHA DE INTEGRIDADE: Comentário duplicado detectado na origem (id '${row.id}').`
      );
    }
    byId.set(row.id, row);
  }

  const sortedRows = [...commentRows].sort(compareCommentsDeterministic);
  const childrenByParent = new Map();
  const roots = [];

  for (const row of sortedRows) {
    const parentId = normalizeNullableString(row.parentId);
    if (parentId === null) {
      roots.push(row);
      continue;
    }

    if (parentId === row.id) {
      throw new CommentsMigrationError(
        `FALHA DE INTEGRIDADE: Ciclo detectado na hierarquia de comentários (auto-referência em '${row.id}').`
      );
    }

    if (!byId.has(parentId)) {
      throw new CommentsMigrationError(
        `FALHA DE INTEGRIDADE: Comentário '${row.id}' referencia pai inexistente ('${parentId}').`
      );
    }

    if (!childrenByParent.has(parentId)) {
      childrenByParent.set(parentId, []);
    }
    childrenByParent.get(parentId).push(row);
  }

  const ordered = [];
  const visited = new Set();

  for (let i = 0; i < roots.length; i += 1) {
    const root = roots[i];
    if (!visited.has(root.id)) {
      visited.add(root.id);
      ordered.push(root);
    }
  }

  for (let i = 0; i < ordered.length; i += 1) {
    const current = ordered[i];
    const children = childrenByParent.get(current.id) || [];
    for (const child of children) {
      if (visited.has(child.id)) {
        throw new CommentsMigrationError(
          `FALHA DE INTEGRIDADE: Ciclo detectado na hierarquia de comentários envolvendo '${child.id}'.`
        );
      }
      visited.add(child.id);
      ordered.push(child);
    }
  }

  if (ordered.length !== commentRows.length) {
    throw new CommentsMigrationError(
      "FALHA DE INTEGRIDADE: Ciclo detectado na hierarquia de comentários (existem registros inacessíveis a partir das raízes)."
    );
  }

  return ordered;
}

function getNaivePolicyForColumn(tableSchemaMap, tableName, colName) {
  const dataType = tableSchemaMap?.get(`${tableName}.${colName}`);
  if (dataType === "timestamp without time zone") {
    return "utc";
  }
  return "reject";
}

function areCommentsEquivalent(src, dest, options = {}) {
  const {
    srcNaivePolicy = "utc",
    destNaivePolicy = "reject",
    rejectDate = true,
  } = options;
  return (
    src.id === dest.id &&
    src.userId === dest.userId &&
    src.animeId === dest.animeId &&
    src.episodeId === dest.episodeId &&
    src.content === dest.content &&
    normalizeNullableString(src.parentId) === normalizeNullableString(dest.parentId) &&
    Boolean(src.isSpoiler ?? false) === Boolean(dest.isSpoiler ?? false) &&
    normalizeNullableString(src.imageUrl) === normalizeNullableString(dest.imageUrl) &&
    parseTimestampToUtcMicros(src.createdAt, "comment.createdAt", {
      allowNull: false,
      naivePolicy: srcNaivePolicy,
      rejectDate,
    }) ===
      parseTimestampToUtcMicros(dest.createdAt, "comment.createdAt", {
        allowNull: false,
        naivePolicy: destNaivePolicy,
        rejectDate,
      }) &&
    parseTimestampToUtcMicros(src.updatedAt, "comment.updatedAt", {
      allowNull: false,
      naivePolicy: srcNaivePolicy,
      rejectDate,
    }) ===
      parseTimestampToUtcMicros(dest.updatedAt, "comment.updatedAt", {
        allowNull: false,
        naivePolicy: destNaivePolicy,
        rejectDate,
      })
  );
}

function areLikesEquivalent(src, dest, options = {}) {
  const {
    srcNaivePolicy = "utc",
    destNaivePolicy = "reject",
    rejectDate = true,
  } = options;
  return (
    src.id === dest.id &&
    src.commentId === dest.commentId &&
    src.userId === dest.userId &&
    (src.type ?? "like") === (dest.type ?? "like") &&
    parseTimestampToUtcMicros(src.createdAt, "comment_like.createdAt", {
      allowNull: false,
      naivePolicy: srcNaivePolicy,
      rejectDate,
    }) ===
      parseTimestampToUtcMicros(dest.createdAt, "comment_like.createdAt", {
        allowNull: false,
        naivePolicy: destNaivePolicy,
        rejectDate,
      })
  );
}

function areReportsEquivalent(src, dest, options = {}) {
  const {
    srcNaivePolicy = "utc",
    destNaivePolicy = "reject",
    rejectDate = true,
  } = options;
  return (
    src.id === dest.id &&
    src.commentId === dest.commentId &&
    src.userId === dest.userId &&
    src.reason === dest.reason &&
    (src.status ?? "pending") === (dest.status ?? "pending") &&
    parseTimestampToUtcMicros(src.resolvedAt, "comment_report.resolvedAt", {
      allowNull: true,
      naivePolicy: srcNaivePolicy,
      rejectDate,
    }) ===
      parseTimestampToUtcMicros(dest.resolvedAt, "comment_report.resolvedAt", {
        allowNull: true,
        naivePolicy: destNaivePolicy,
        rejectDate,
      }) &&
    normalizeNullableString(src.resolvedBy) === normalizeNullableString(dest.resolvedBy) &&
    parseTimestampToUtcMicros(src.createdAt, "comment_report.createdAt", {
      allowNull: false,
      naivePolicy: srcNaivePolicy,
      rejectDate,
    }) ===
      parseTimestampToUtcMicros(dest.createdAt, "comment_report.createdAt", {
        allowNull: false,
        naivePolicy: destNaivePolicy,
        rejectDate,
      })
  );
}

function areTypingEquivalent(src, dest, options = {}) {
  const {
    srcNaivePolicy = "utc",
    destNaivePolicy = "reject",
    rejectDate = true,
  } = options;
  return (
    src.animeId === dest.animeId &&
    src.episodeId === dest.episodeId &&
    src.userId === dest.userId &&
    parseTimestampToUtcMicros(src.expiresAt, "comment_typing.expiresAt", {
      allowNull: false,
      naivePolicy: srcNaivePolicy,
      rejectDate,
    }) ===
      parseTimestampToUtcMicros(dest.expiresAt, "comment_typing.expiresAt", {
        allowNull: false,
        naivePolicy: destNaivePolicy,
        rejectDate,
      }) &&
    parseTimestampToUtcMicros(src.updatedAt, "comment_typing.updatedAt", {
      allowNull: false,
      naivePolicy: srcNaivePolicy,
      rejectDate,
    }) ===
      parseTimestampToUtcMicros(dest.updatedAt, "comment_typing.updatedAt", {
        allowNull: false,
        naivePolicy: destNaivePolicy,
        rejectDate,
      })
  );
}

async function inspectTableTimestampSchema(client, targetLabel) {
  const expectedCols = [
    ["comment", "createdAt"],
    ["comment", "updatedAt"],
    ["comment_like", "createdAt"],
    ["comment_report", "resolvedAt"],
    ["comment_report", "createdAt"],
    ["comment_typing", "expiresAt"],
    ["comment_typing", "updatedAt"],
  ];
  const res = await client.query(
    `SELECT table_name, column_name, data_type, udt_name
     FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name = ANY($1::text[])
       AND column_name = ANY($2::text[]);`,
    [COMMENT_DOMAIN_TABLES, ["createdAt", "updatedAt", "resolvedAt", "expiresAt"]]
  );
  const schemaMap = new Map();
  for (const row of res?.rows || []) {
    const key = `${row.table_name}.${row.column_name}`;
    const dt = String(row.data_type || "").toLowerCase();
    if (dt !== "timestamp with time zone" && dt !== "timestamp without time zone") {
      throw new CommentsMigrationError(
        `FALHA DE INTEGRIDADE DE SCHEMA (${targetLabel}): Tipo de coluna de timestamp não suportado em '${key}': '${dt || row.udt_name}'.`
      );
    }
    schemaMap.set(key, dt);
  }
  if (schemaMap.size > 0) {
    for (const [tbl, col] of expectedCols) {
      if (!schemaMap.has(`${tbl}.${col}`)) {
        throw new CommentsMigrationError(
          `FALHA DE INTEGRIDADE DE SCHEMA (${targetLabel}): Coluna de timestamp obrigatória '${tbl}.${col}' ausente.`
        );
      }
    }
  }
  return schemaMap;
}

function sqlUtcMicrosExpr(schemaMap, tableName, columnName) {
  const dataType = schemaMap?.get(`${tableName}.${columnName}`);
  if (dataType === "timestamp without time zone") {
    return `to_char("${columnName}", 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "${columnName}"`;
  }
  return `to_char("${columnName}" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "${columnName}"`;
}

function collectEnabledBlockingTriggers(rows, { requireLockGucCheck = false } = {}) {
  const coverageByTable = new Map(COMMENT_DOMAIN_TABLES.map((t) => [t, 0]));
  for (const row of rows || []) {
    const tableName = String(row.table_name || "");
    if (!coverageByTable.has(tableName)) continue;
    const enabled = String(row.tgenabled || "");
    const tgtype = Number(row.tgtype || 0);
    const procSrc = String(row.proc_src || "");
    const isEnabled = enabled === "O" || enabled === "A";
    const isBefore = (tgtype & 2) !== 0;
    const raisesException = /\braise\s+exception\b/i.test(procSrc);
    const hasMigrationLockCheck = procSrc.includes("hikari.comments_migration_lock");

    if (!isEnabled || !isBefore || !raisesException) continue;
    if (requireLockGucCheck && !hasMigrationLockCheck) continue;

    coverageByTable.set(tableName, coverageByTable.get(tableName) | (tgtype & (4 | 8 | 16)));
  }

  const missingTables = [];
  for (const [tableName, opsMask] of coverageByTable.entries()) {
    // INSERT (4) | DELETE (8) | UPDATE (16) = 28
    if ((opsMask & 28) !== 28) {
      missingTables.push(tableName);
    }
  }
  return missingTables;
}

async function verifyCoreWriteFreeze(coreClient) {
  let readOnlyDefault;
  try {
    const roRes = await coreClient.query(`SHOW default_transaction_read_only;`);
    const val = String(roRes?.rows?.[0]?.default_transaction_read_only || "").trim().toLowerCase();
    readOnlyDefault = val === "on" || val === "true";
  } catch {
    readOnlyDefault = false;
  }

  if (readOnlyDefault) {
    return { mode: "default_transaction_read_only" };
  }

  let locksRes;
  try {
    locksRes = await coreClient.query(
      `SELECT
         c.relname AS table_name,
         l.mode AS lock_mode
       FROM pg_locks l
       INNER JOIN pg_class c ON c.oid = l.relation
       INNER JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public'
         AND l.locktype = 'relation'
         AND l.pid = pg_backend_pid()
         AND l.granted = true
         AND l.mode = ANY($1::text[])
         AND c.relname = ANY($2::text[]);`,
      [
        ["ShareLock", "ExclusiveLock", "AccessExclusiveLock"],
        COMMENT_DOMAIN_TABLES,
      ]
    );
  } catch {
    locksRes = { rows: [] };
  }

  const lockedTables = new Set((locksRes?.rows || []).map((r) => r.table_name));
  const missingTables = COMMENT_DOMAIN_TABLES.filter((t) => !lockedTables.has(t));

  if (missingTables.length > 0) {
    try {
      const trigRes = await coreClient.query(
        `SELECT
           c.relname AS table_name,
           t.tgname AS trigger_name,
           t.tgtype::int AS tgtype,
           t.tgenabled::text AS tgenabled,
           p.prosrc AS proc_src
         FROM pg_trigger t
         INNER JOIN pg_class c ON c.oid = t.tgrelid
         INNER JOIN pg_namespace n ON n.oid = c.relnamespace
         INNER JOIN pg_proc p ON p.oid = t.tgfoid
         WHERE n.nspname = 'public'
           AND NOT t.tgisinternal
           AND c.relname = ANY($1::text[]);`,
        [COMMENT_DOMAIN_TABLES]
      );
      const missingTriggers = collectEnabledBlockingTriggers(trigRes?.rows, {
        requireLockGucCheck: false,
      });
      if (missingTriggers.length === 0) {
        return { mode: "freeze_triggers" };
      }
    } catch {
      // ignore
    }

    throw new CommentsMigrationError(
      `BLOQUEIO DE CORTE (CORE): Locks transacionais SHARE não foram confirmados como ativos nas tabelas [${missingTables.join(", ")}] no banco CORE. A migração exige a aquisição prévia e comprovação de SHARE locks em todas as tabelas de domínio antes da leitura.`
    );
  }

  return { mode: "transactional_share_locks" };
}

async function verifyCommentsConcurrencyProtection(commentsClient) {
  let locksRes;
  try {
    locksRes = await commentsClient.query(
      `SELECT
         c.relname AS table_name,
         l.mode AS lock_mode
       FROM pg_locks l
       INNER JOIN pg_class c ON c.oid = l.relation
       INNER JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public'
         AND l.locktype = 'relation'
         AND l.pid = pg_backend_pid()
         AND l.granted = true
         AND l.mode = ANY($1::text[])
         AND c.relname = ANY($2::text[]);`,
      [
        ["ExclusiveLock", "AccessExclusiveLock"],
        COMMENT_DOMAIN_TABLES,
      ]
    );
  } catch {
    locksRes = { rows: [] };
  }

  const lockedTables = new Set((locksRes?.rows || []).map((r) => r.table_name));
  const missingTables = COMMENT_DOMAIN_TABLES.filter((t) => !lockedTables.has(t));

  if (missingTables.length > 0) {
    try {
      const trigRes = await commentsClient.query(
        `SELECT
           c.relname AS table_name,
           t.tgname AS trigger_name,
           t.tgtype::int AS tgtype,
           t.tgenabled::text AS tgenabled,
           p.prosrc AS proc_src
         FROM pg_trigger t
         INNER JOIN pg_class c ON c.oid = t.tgrelid
         INNER JOIN pg_namespace n ON n.oid = c.relnamespace
         INNER JOIN pg_proc p ON p.oid = t.tgfoid
         WHERE n.nspname = 'public'
           AND NOT t.tgisinternal
           AND c.relname = ANY($1::text[]);`,
        [COMMENT_DOMAIN_TABLES]
      );
      const missingTriggers = collectEnabledBlockingTriggers(trigRes?.rows, {
        requireLockGucCheck: true,
      });
      if (missingTriggers.length === 0) {
        return { mode: "maintenance_guard_triggers_and_exclusive_lock" };
      }
    } catch {
      // ignore
    }

    throw new CommentsMigrationError(
      `BLOQUEIO DE CONCORRÊNCIA (COMMENTS): Locks transacionais EXCLUSIVE não foram confirmados como ativos nas tabelas [${missingTables.join(", ")}] no banco COMMENTS. A migração exige a aquisição prévia e comprovação de EXCLUSIVE locks (ExclusiveLock ou AccessExclusiveLock) em todas as tabelas de destino para bloquear escritores concorrentes.`
    );
  }

  return { mode: "transactional_exclusive_locks" };
}

function buildPairKey(commentId, userId) {
  return `${commentId}\u0000${userId}`;
}

function buildTypingKey(animeId, episodeId, userId) {
  return `${animeId}\u0000${episodeId}\u0000${userId}`;
}

/**
 * 4. runCommentsDataMigration(): fluxo completo com ordem segura das operações e liberação resiliente.
 */
export async function runCommentsDataMigration({
  coreUrl = process.env.DATABASE_URL,
  commentsUrl = process.env.DATABASE_URL_COMMENTS,
  coreNeonApiKey = process.env.NEON_API_KEY_CORE,
  coreNeonOrgId = process.env.NEON_ORG_ID_CORE,
  neonApiKey = process.env.NEON_API_KEY,
  neonOrgId = process.env.NEON_ORG_ID,
  orgId,
  dryRun = false,
  logger = console,
  poolFactory = (url) =>
    new pg.Pool({
      connectionString: url,
      max: 1,
      types: createTimestampPreservingPgTypes(),
    }),
  fetchImpl = fetch,
  timeoutMs,
  maxPages,
} = {}) {
  const log = typeof logger?.log === "function" ? logger.log.bind(logger) : () => {};
  const errorLog = typeof logger?.error === "function" ? logger.error.bind(logger) : log;

  log("[comments-data-migrate] Validando conexões e chaves de API Neon...");

  // 1. Validar URLs e credenciais separadas (CORE e COMMENTS) antes de criar pools ou consultar a API Neon
  const validated = validateCommentsMigrationConnections({
    coreUrl,
    commentsUrl,
  });

  const resolvedCommentsOrgId = orgId !== undefined ? orgId : neonOrgId;
  const disallowedShared = [validated.coreUrl, validated.commentsUrl];

  const coreCreds = validateNeonCredentialsPair({
    apiKey: coreNeonApiKey,
    orgId: coreNeonOrgId,
    targetLabel: "CORE",
    apiKeyName: "NEON_API_KEY_CORE",
    orgIdName: "NEON_ORG_ID_CORE",
    disallowedValues: disallowedShared,
  });

  const commentsCreds = validateNeonCredentialsPair({
    apiKey: neonApiKey,
    orgId: resolvedCommentsOrgId,
    targetLabel: "COMMENTS",
    apiKeyName: "NEON_API_KEY",
    orgIdName: "NEON_ORG_ID",
    disallowedValues: disallowedShared,
  });

  if (coreCreds.cleanOrgId === commentsCreds.cleanApiKey) {
    throw new CommentsMigrationError(
      "BLOQUEIO (CORE): NEON_ORG_ID_CORE inválido na definição da organização."
    );
  }
  if (commentsCreds.cleanOrgId === coreCreds.cleanApiKey) {
    throw new CommentsMigrationError(
      "BLOQUEIO (COMMENTS): NEON_ORG_ID inválido na definição da organização."
    );
  }

  // 2. Consultar e validar as identidades CORE e COMMENTS pela API Neon antes de abrir transações PostgreSQL
  // e exigir projetos Neon distintos, sem cruzar credenciais ou usar fallback
  const { coreNeon, commentsNeon } = await verifyDistinctDatabaseIdentities({
    coreConn: validated.core,
    commentsConn: validated.comments,
    coreApiKey: coreCreds.cleanApiKey,
    coreOrgId: coreCreds.cleanOrgId,
    commentsApiKey: commentsCreds.cleanApiKey,
    commentsOrgId: commentsCreds.cleanOrgId,
    fetchImpl,
    timeoutMs,
    maxPages,
  });

  log(`[comments-data-migrate] Identidade Neon comprovada (CORE: ${coreNeon.projectId}, COMMENTS: ${commentsNeon.projectId}).`);

  let corePool = null;
  let commentsPool = null;
  let coreClient = null;
  let commentsClient = null;
  let caughtErr = null;
  let cleanupErr = null;
  let result = null;

  try {
    // 3. Criar pools de forma sequencial e segura
    corePool = poolFactory(validated.coreUrl, "core");
    commentsPool = poolFactory(validated.commentsUrl, "comments");

    // 4. Depois da validação, conectar aos bancos
    coreClient = await corePool.connect();
    // Abrir CORE com snapshot consistente REPEATABLE READ READ ONLY
    await coreClient.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await coreClient.query("SET LOCAL TIME ZONE 'UTC';");
    await coreClient.query("SET LOCAL lock_timeout = '10s';");
    await coreClient.query("SET LOCAL statement_timeout = '120s';");

    try {
      await coreClient.query(
        `LOCK TABLE "comment", "comment_like", "comment_report", "comment_typing" IN SHARE MODE;`
      );
    } catch (lockErr) {
      const code = lockErr?.code;
      if (code === "55P03" || code === "40P01" || /lock timeout|deadlock/i.test(lockErr?.message || "")) {
        throw new CommentsMigrationError(
          `BLOQUEIO DE CORTE (CORE): Falha ou timeout ao adquirir SHARE locks nas tabelas CORE (SQLSTATE ${code || "TIMEOUT"}).`
        );
      }
      throw new CommentsMigrationError(
        `BLOQUEIO DE CORTE (CORE): Erro ao adquirir SHARE locks nas tabelas CORE: ${lockErr?.message || lockErr}`
      );
    }

    commentsClient = await commentsPool.connect();

    // Validar identidade efetiva dos bancos comparando current_database() com o nome na URL
    await inspectDatabaseIdentity(coreClient, validated.core.databaseName, "CORE");
    await inspectDatabaseIdentity(commentsClient, validated.comments.databaseName, "COMMENTS");

    // 5. Modo DRY-RUN
    if (dryRun) {
      log("[comments-data-migrate] Modo DRY-RUN ativo. Identidade dos projetos Neon verificada. Executando exclusivamente leitura no COMMENTS (SELECT 1)...");
      await commentsClient.query("SELECT 1;");

      const coreCommentCount = await coreClient.query(`SELECT count(*)::int as count FROM "comment";`);
      const coreLikeCount = await coreClient.query(`SELECT count(*)::int as count FROM "comment_like";`);
      const coreReportCount = await coreClient.query(`SELECT count(*)::int as count FROM "comment_report";`);
      const coreTypingCount = await coreClient.query(`SELECT count(*)::int as count FROM "comment_typing";`);

      const stats = {
        core: {
          comments: coreCommentCount.rows[0].count,
          likes: coreLikeCount.rows[0].count,
          reports: coreReportCount.rows[0].count,
          typing: coreTypingCount.rows[0].count,
        },
      };

      log("[comments-data-migrate] Auditoria Dry-Run concluída com sucesso (Zero escritas realizadas).", stats);
      await coreClient.query("ROLLBACK");
      result = { success: true, dryRun: true, stats };
    } else {
      log("[comments-data-migrate] Conectado ao CORE (REPEATABLE READ READ ONLY) e COMMENTS com sucesso (Projetos Neon distintos comprovados).");

      // 6. Exigir comprovação de congelamento efetivo de escritas no CORE antes de ler os dados
      const coreFreeze = await verifyCoreWriteFreeze(coreClient);
      const coreTsSchema = await inspectTableTimestampSchema(coreClient, "CORE");

      // Ler todo o snapshot consistente da origem (CORE) dentro da mesma transação REPEATABLE READ READ ONLY
      const commentsRes = await coreClient.query(
        `SELECT "id", "userId", "animeId", "episodeId", "content", "parentId", "isSpoiler", "imageUrl", ${sqlUtcMicrosExpr(coreTsSchema, "comment", "createdAt")}, ${sqlUtcMicrosExpr(coreTsSchema, "comment", "updatedAt")}
         FROM "comment";`
      );
      const likesRes = await coreClient.query(
        `SELECT "id", "commentId", "userId", "type", ${sqlUtcMicrosExpr(coreTsSchema, "comment_like", "createdAt")}
         FROM "comment_like"
         ORDER BY "createdAt" ASC, "id" ASC;`
      );
      const reportsRes = await coreClient.query(
        `SELECT "id", "commentId", "userId", "reason", "status", ${sqlUtcMicrosExpr(coreTsSchema, "comment_report", "resolvedAt")}, "resolvedBy", ${sqlUtcMicrosExpr(coreTsSchema, "comment_report", "createdAt")}
         FROM "comment_report"
         ORDER BY "createdAt" ASC, "id" ASC;`
      );
      const typingRes = await coreClient.query(
        `SELECT "animeId", "episodeId", "userId", ${sqlUtcMicrosExpr(coreTsSchema, "comment_typing", "expiresAt")}, ${sqlUtcMicrosExpr(coreTsSchema, "comment_typing", "updatedAt")}
         FROM "comment_typing"
         ORDER BY "animeId" ASC, "episodeId" ASC, "userId" ASC;`
      );

      // Normalizar timestamps na origem com precisão integral de microssegundos (abortando em ambiguidade ou Date)
      const normalizedCoreComments = commentsRes.rows.map((row) => ({
        ...row,
        createdAt: normalizeTimestampUtcIso(row.createdAt, "comment.createdAt", {
          allowNull: false,
          naivePolicy: getNaivePolicyForColumn(coreTsSchema, "comment", "createdAt"),
          rejectDate: true,
        }),
        updatedAt: normalizeTimestampUtcIso(row.updatedAt, "comment.updatedAt", {
          allowNull: false,
          naivePolicy: getNaivePolicyForColumn(coreTsSchema, "comment", "updatedAt"),
          rejectDate: true,
        }),
      }));

      const normalizedCoreLikes = likesRes.rows.map((row) => ({
        ...row,
        createdAt: normalizeTimestampUtcIso(row.createdAt, "comment_like.createdAt", {
          allowNull: false,
          naivePolicy: getNaivePolicyForColumn(coreTsSchema, "comment_like", "createdAt"),
          rejectDate: true,
        }),
      }));

      const normalizedCoreReports = reportsRes.rows.map((row) => ({
        ...row,
        resolvedAt: normalizeTimestampUtcIso(row.resolvedAt, "comment_report.resolvedAt", {
          allowNull: true,
          naivePolicy: getNaivePolicyForColumn(coreTsSchema, "comment_report", "resolvedAt"),
          rejectDate: true,
        }),
        createdAt: normalizeTimestampUtcIso(row.createdAt, "comment_report.createdAt", {
          allowNull: false,
          naivePolicy: getNaivePolicyForColumn(coreTsSchema, "comment_report", "createdAt"),
          rejectDate: true,
        }),
      }));

      const normalizedCoreTyping = typingRes.rows.map((row) => ({
        ...row,
        expiresAt: normalizeTimestampUtcIso(row.expiresAt, "comment_typing.expiresAt", {
          allowNull: false,
          naivePolicy: getNaivePolicyForColumn(coreTsSchema, "comment_typing", "expiresAt"),
          rejectDate: true,
        }),
        updatedAt: normalizeTimestampUtcIso(row.updatedAt, "comment_typing.updatedAt", {
          allowNull: false,
          naivePolicy: getNaivePolicyForColumn(coreTsSchema, "comment_typing", "updatedAt"),
          rejectDate: true,
        }),
      }));

      // Ordenação topológica determinística e detecção de ciclos / pais inexistentes antes de escrever
      const orderedComments = sortCommentsTopologically(normalizedCoreComments);
      const coreCommentsById = new Map(orderedComments.map((c) => [c.id, c]));

      for (const l of normalizedCoreLikes) {
        if (!coreCommentsById.has(l.commentId)) {
          throw new CommentsMigrationError(
            `FALHA DE INTEGRIDADE: Curtida '${l.id}' referencia comentário inexistente ('${l.commentId}') na origem.`
          );
        }
      }
      for (const r of normalizedCoreReports) {
        if (!coreCommentsById.has(r.commentId)) {
          throw new CommentsMigrationError(
            `FALHA DE INTEGRIDADE: Denúncia '${r.id}' referencia comentário inexistente ('${r.commentId}') na origem.`
          );
        }
      }

      const stats = {
        core: {
          comments: orderedComments.length,
          likes: normalizedCoreLikes.length,
          reports: normalizedCoreReports.length,
          typing: normalizedCoreTyping.length,
        },
        transferred: {
          comments: 0,
          likes: 0,
          reports: 0,
          typing: 0,
        },
        existing: {
          comments: 0,
          likes: 0,
          reports: 0,
          typing: 0,
        },
        validated: {
          comments: 0,
          likes: 0,
          reports: 0,
          typing: 0,
        },
      };

      // 7. Abrir transação explícita no COMMENTS, adquirir advisory lock + lock exclusivo de tabela + provar proteção contra escritores concorrentes
      let commentsProtection = null;
      await commentsClient.query("BEGIN");
      try {
        await commentsClient.query("SET LOCAL TIME ZONE 'UTC';");

        try {
          const lockRes = await commentsClient.query(
            `SELECT pg_advisory_xact_lock(${COMMENTS_DATA_MIGRATION_LOCK_ID});`
          );
          if (lockRes?.rows?.[0]?.pg_advisory_xact_lock === false || lockRes?.acquired === false) {
            throw new Error("Advisory lock recusado");
          }
        } catch (lockErr) {
          if (lockErr instanceof CommentsMigrationError) throw lockErr;
          throw new CommentsMigrationError(
            `BLOQUEIO DE CONCORRÊNCIA: Falha ao adquirir advisory lock (${COMMENTS_DATA_MIGRATION_LOCK_ID}) no banco COMMENTS.`
          );
        }

        try {
          await commentsClient.query(
            `LOCK TABLE "comment", "comment_like", "comment_report", "comment_typing" IN EXCLUSIVE MODE;`
          );
        } catch (tableLockErr) {
          if (tableLockErr instanceof CommentsMigrationError) throw tableLockErr;
          throw new CommentsMigrationError(
            "BLOQUEIO DE CONCORRÊNCIA (COMMENTS): Não foi possível adquirir LOCK TABLE IN EXCLUSIVE MODE nas tabelas de comentários."
          );
        }

        commentsProtection = await verifyCommentsConcurrencyProtection(commentsClient);
        await commentsClient.query(
          `SELECT set_config('hikari.comments_migration_lock', $1, true);`,
          [String(COMMENTS_DATA_MIGRATION_LOCK_ID)]
        );

        const commentsTsSchema = await inspectTableTimestampSchema(commentsClient, "COMMENTS");

        // Carregar estado atual do destino dentro da transação com lock exclusivo da migração
        const existingCommentsRes = await commentsClient.query(
          `SELECT "id", "userId", "animeId", "episodeId", "content", "parentId", "isSpoiler", "imageUrl", ${sqlUtcMicrosExpr(commentsTsSchema, "comment", "createdAt")}, ${sqlUtcMicrosExpr(commentsTsSchema, "comment", "updatedAt")}
           FROM "comment";`
        );
        const existingLikesRes = await commentsClient.query(
          `SELECT "id", "commentId", "userId", "type", ${sqlUtcMicrosExpr(commentsTsSchema, "comment_like", "createdAt")}
           FROM "comment_like";`
        );
        const existingReportsRes = await commentsClient.query(
          `SELECT "id", "commentId", "userId", "reason", "status", ${sqlUtcMicrosExpr(commentsTsSchema, "comment_report", "resolvedAt")}, "resolvedBy", ${sqlUtcMicrosExpr(commentsTsSchema, "comment_report", "createdAt")}
           FROM "comment_report";`
        );
        const existingTypingRes = await commentsClient.query(
          `SELECT "animeId", "episodeId", "userId", ${sqlUtcMicrosExpr(commentsTsSchema, "comment_typing", "expiresAt")}, ${sqlUtcMicrosExpr(commentsTsSchema, "comment_typing", "updatedAt")}
           FROM "comment_typing";`
        );

        const destCommentsById = new Map(existingCommentsRes.rows.map((row) => [row.id, row]));
        const destLikesById = new Map(existingLikesRes.rows.map((row) => [row.id, row]));
        const destLikesByPair = new Map(
          existingLikesRes.rows.map((row) => [buildPairKey(row.commentId, row.userId), row])
        );
        const destReportsById = new Map(existingReportsRes.rows.map((row) => [row.id, row]));
        const destReportsByPair = new Map(
          existingReportsRes.rows.map((row) => [buildPairKey(row.commentId, row.userId), row])
        );
        const destTypingByKey = new Map(
          existingTypingRes.rows.map((row) => [
            buildTypingKey(row.animeId, row.episodeId, row.userId),
            row,
          ])
        );

        // 8. Inserção / validação semântica de comment em ordem topológica (sem ON CONFLICT DO NOTHING)
        for (const c of orderedComments) {
          const existing = destCommentsById.get(c.id);
          if (existing) {
            if (
              !areCommentsEquivalent(c, existing, {
                srcNaivePolicy: "reject",
                destNaivePolicy: getNaivePolicyForColumn(commentsTsSchema, "comment", "createdAt"),
                rejectDate: true,
              })
            ) {
              throw new CommentsMigrationError(
                `CONFLITO SEMÂNTICO (comment): Registro '${c.id}' já existe no destino com conteúdo divergente.`
              );
            }
            stats.existing.comments += 1;
            continue;
          }

          const parentId = normalizeNullableString(c.parentId);
          if (parentId !== null && !destCommentsById.has(parentId)) {
            throw new CommentsMigrationError(
              `FALHA DE INTEGRIDADE (comment): Comentário pai '${parentId}' não está presente no destino antes de '${c.id}'.`
            );
          }

          const insertRes = await commentsClient.query(
            `INSERT INTO "comment" ("id", "userId", "animeId", "episodeId", "content", "parentId", "isSpoiler", "imageUrl", "createdAt", "updatedAt")
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::timestamptz, $10::timestamptz);`,
            [
              c.id,
              c.userId,
              c.animeId,
              c.episodeId,
              c.content,
              parentId,
              Boolean(c.isSpoiler ?? false),
              normalizeNullableString(c.imageUrl),
              c.createdAt,
              c.updatedAt,
            ]
          );
          if ((insertRes?.rowCount ?? 0) !== 1) {
            throw new CommentsMigrationError(
              `FALHA DE ESCRITA (comment): Inserção de '${c.id}' não produziu exatamente 1 linha.`
            );
          }
          destCommentsById.set(c.id, c);
          stats.transferred.comments += 1;
        }

        // 9. Inserção / validação semântica de comment_like (PK id + UNIQUE (commentId, userId))
        for (const l of normalizedCoreLikes) {
          const pairKey = buildPairKey(l.commentId, l.userId);
          const existingById = destLikesById.get(l.id);
          const existingByPair = destLikesByPair.get(pairKey);

          if (existingById || existingByPair) {
            if (
              !existingById ||
              !existingByPair ||
              existingById.id !== existingByPair.id ||
              !areLikesEquivalent(l, existingById, {
                srcNaivePolicy: "reject",
                destNaivePolicy: getNaivePolicyForColumn(commentsTsSchema, "comment_like", "createdAt"),
                rejectDate: true,
              })
            ) {
              throw new CommentsMigrationError(
                `CONFLITO SEMÂNTICO (comment_like): Conflito de chave ou conteúdo divergente para '${l.id}' (${l.commentId}, ${l.userId}).`
              );
            }
            stats.existing.likes += 1;
            continue;
          }

          if (!destCommentsById.has(l.commentId)) {
            throw new CommentsMigrationError(
              `FALHA DE INTEGRIDADE (comment_like): Comentário '${l.commentId}' ausente no destino para '${l.id}'.`
            );
          }

          const insertRes = await commentsClient.query(
            `INSERT INTO "comment_like" ("id", "commentId", "userId", "type", "createdAt")
             VALUES ($1, $2, $3, $4, $5::timestamptz);`,
            [l.id, l.commentId, l.userId, l.type ?? "like", l.createdAt]
          );
          if ((insertRes?.rowCount ?? 0) !== 1) {
            throw new CommentsMigrationError(
              `FALHA DE ESCRITA (comment_like): Inserção de '${l.id}' não produziu exatamente 1 linha.`
            );
          }
          destLikesById.set(l.id, l);
          destLikesByPair.set(pairKey, l);
          stats.transferred.likes += 1;
        }

        // 10. Inserção / validação semântica de comment_report (PK id + UNIQUE (commentId, userId))
        for (const r of normalizedCoreReports) {
          const pairKey = buildPairKey(r.commentId, r.userId);
          const existingById = destReportsById.get(r.id);
          const existingByPair = destReportsByPair.get(pairKey);

          if (existingById || existingByPair) {
            if (
              !existingById ||
              !existingByPair ||
              existingById.id !== existingByPair.id ||
              !areReportsEquivalent(r, existingById, {
                srcNaivePolicy: "reject",
                destNaivePolicy: getNaivePolicyForColumn(commentsTsSchema, "comment_report", "createdAt"),
                rejectDate: true,
              })
            ) {
              throw new CommentsMigrationError(
                `CONFLITO SEMÂNTICO (comment_report): Conflito de chave ou conteúdo divergente para '${r.id}' (${r.commentId}, ${r.userId}).`
              );
            }
            stats.existing.reports += 1;
            continue;
          }

          if (!destCommentsById.has(r.commentId)) {
            throw new CommentsMigrationError(
              `FALHA DE INTEGRIDADE (comment_report): Comentário '${r.commentId}' ausente no destino para '${r.id}'.`
            );
          }

          const insertRes = await commentsClient.query(
            `INSERT INTO "comment_report" ("id", "commentId", "userId", "reason", "status", "resolvedAt", "resolvedBy", "createdAt")
             VALUES ($1, $2, $3, $4, $5, $6::timestamptz, $7, $8::timestamptz);`,
            [
              r.id,
              r.commentId,
              r.userId,
              r.reason,
              r.status ?? "pending",
              r.resolvedAt ?? null,
              normalizeNullableString(r.resolvedBy),
              r.createdAt,
            ]
          );
          if ((insertRes?.rowCount ?? 0) !== 1) {
            throw new CommentsMigrationError(
              `FALHA DE ESCRITA (comment_report): Inserção de '${r.id}' não produziu exatamente 1 linha.`
            );
          }
          destReportsById.set(r.id, r);
          destReportsByPair.set(pairKey, r);
          stats.transferred.reports += 1;
        }

        // 11. Inserção / validação semântica de comment_typing (PK (animeId, episodeId, userId))
        for (const t of normalizedCoreTyping) {
          const typingKey = buildTypingKey(t.animeId, t.episodeId, t.userId);
          const existing = destTypingByKey.get(typingKey);

          if (existing) {
            if (
              !areTypingEquivalent(t, existing, {
                srcNaivePolicy: "reject",
                destNaivePolicy: getNaivePolicyForColumn(commentsTsSchema, "comment_typing", "expiresAt"),
                rejectDate: true,
              })
            ) {
              throw new CommentsMigrationError(
                `CONFLITO SEMÂNTICO (comment_typing): Presença já existe no destino com timestamps divergentes (${t.animeId}, ${t.episodeId}, ${t.userId}).`
              );
            }
            stats.existing.typing += 1;
            continue;
          }

          const insertRes = await commentsClient.query(
            `INSERT INTO "comment_typing" ("animeId", "episodeId", "userId", "expiresAt", "updatedAt")
             VALUES ($1, $2, $3, $4::timestamptz, $5::timestamptz);`,
            [t.animeId, t.episodeId, t.userId, t.expiresAt, t.updatedAt]
          );
          if ((insertRes?.rowCount ?? 0) !== 1) {
            throw new CommentsMigrationError(
              `FALHA DE ESCRITA (comment_typing): Inserção de presença (${t.animeId}, ${t.episodeId}, ${t.userId}) não produziu exatamente 1 linha.`
            );
          }
          destTypingByKey.set(typingKey, t);
          stats.transferred.typing += 1;
        }

        // 12. Validação transacional integral ANTES do COMMIT (registro por registro, microssegundos e integridade referencial)
        const verifyCommentsRes = await commentsClient.query(
          `SELECT "id", "userId", "animeId", "episodeId", "content", "parentId", "isSpoiler", "imageUrl", ${sqlUtcMicrosExpr(commentsTsSchema, "comment", "createdAt")}, ${sqlUtcMicrosExpr(commentsTsSchema, "comment", "updatedAt")}
           FROM "comment";`
        );
        const verifyLikesRes = await commentsClient.query(
          `SELECT "id", "commentId", "userId", "type", ${sqlUtcMicrosExpr(commentsTsSchema, "comment_like", "createdAt")}
           FROM "comment_like";`
        );
        const verifyReportsRes = await commentsClient.query(
          `SELECT "id", "commentId", "userId", "reason", "status", ${sqlUtcMicrosExpr(commentsTsSchema, "comment_report", "resolvedAt")}, "resolvedBy", ${sqlUtcMicrosExpr(commentsTsSchema, "comment_report", "createdAt")}
           FROM "comment_report";`
        );
        const verifyTypingRes = await commentsClient.query(
          `SELECT "animeId", "episodeId", "userId", ${sqlUtcMicrosExpr(commentsTsSchema, "comment_typing", "expiresAt")}, ${sqlUtcMicrosExpr(commentsTsSchema, "comment_typing", "updatedAt")}
           FROM "comment_typing";`
        );

        const verifiedCommentsById = new Map(verifyCommentsRes.rows.map((row) => [row.id, row]));
        const verifiedLikesById = new Map(verifyLikesRes.rows.map((row) => [row.id, row]));
        const verifiedLikesByPair = new Map(
          verifyLikesRes.rows.map((row) => [buildPairKey(row.commentId, row.userId), row])
        );
        const verifiedReportsById = new Map(verifyReportsRes.rows.map((row) => [row.id, row]));
        const verifiedReportsByPair = new Map(
          verifyReportsRes.rows.map((row) => [buildPairKey(row.commentId, row.userId), row])
        );
        const verifiedTypingByKey = new Map(
          verifyTypingRes.rows.map((row) => [
            buildTypingKey(row.animeId, row.episodeId, row.userId),
            row,
          ])
        );

        for (const destComment of verifyCommentsRes.rows) {
          const parentId = normalizeNullableString(destComment.parentId);
          if (parentId !== null && !verifiedCommentsById.has(parentId)) {
            throw new CommentsMigrationError(
              `FALHA DE INTEGRIDADE PRÉ-COMMIT (comment): Comentário '${destComment.id}' referencia pai inexistente '${parentId}' no destino.`
            );
          }
        }

        for (const c of orderedComments) {
          const dest = verifiedCommentsById.get(c.id);
          if (
            !dest ||
            !areCommentsEquivalent(c, dest, {
              srcNaivePolicy: "reject",
              destNaivePolicy: getNaivePolicyForColumn(commentsTsSchema, "comment", "createdAt"),
              rejectDate: true,
            })
          ) {
            throw new CommentsMigrationError(
              `FALHA DE VALIDAÇÃO PRÉ-COMMIT (comment): Comentário '${c.id}' ausente ou divergente no destino.`
            );
          }
          stats.validated.comments += 1;
        }

        for (const destLike of verifyLikesRes.rows) {
          if (!verifiedCommentsById.has(destLike.commentId)) {
            throw new CommentsMigrationError(
              `FALHA DE INTEGRIDADE PRÉ-COMMIT (comment_like): Curtida '${destLike.id}' referencia comentário inexistente '${destLike.commentId}' no destino.`
            );
          }
        }

        for (const l of normalizedCoreLikes) {
          const destById = verifiedLikesById.get(l.id);
          const destByPair = verifiedLikesByPair.get(buildPairKey(l.commentId, l.userId));
          if (
            !destById ||
            !destByPair ||
            destById.id !== destByPair.id ||
            !areLikesEquivalent(l, destById, {
              srcNaivePolicy: "reject",
              destNaivePolicy: getNaivePolicyForColumn(commentsTsSchema, "comment_like", "createdAt"),
              rejectDate: true,
            })
          ) {
            throw new CommentsMigrationError(
              `FALHA DE VALIDAÇÃO PRÉ-COMMIT (comment_like): Curtida '${l.id}' ausente ou divergente no destino.`
            );
          }
          stats.validated.likes += 1;
        }

        for (const destReport of verifyReportsRes.rows) {
          if (!verifiedCommentsById.has(destReport.commentId)) {
            throw new CommentsMigrationError(
              `FALHA DE INTEGRIDADE PRÉ-COMMIT (comment_report): Denúncia '${destReport.id}' referencia comentário inexistente '${destReport.commentId}' no destino.`
            );
          }
        }

        for (const r of normalizedCoreReports) {
          const destById = verifiedReportsById.get(r.id);
          const destByPair = verifiedReportsByPair.get(buildPairKey(r.commentId, r.userId));
          if (
            !destById ||
            !destByPair ||
            destById.id !== destByPair.id ||
            !areReportsEquivalent(r, destById, {
              srcNaivePolicy: "reject",
              destNaivePolicy: getNaivePolicyForColumn(commentsTsSchema, "comment_report", "createdAt"),
              rejectDate: true,
            })
          ) {
            throw new CommentsMigrationError(
              `FALHA DE VALIDAÇÃO PRÉ-COMMIT (comment_report): Denúncia '${r.id}' ausente ou divergente no destino.`
            );
          }
          stats.validated.reports += 1;
        }

        for (const t of normalizedCoreTyping) {
          const dest = verifiedTypingByKey.get(buildTypingKey(t.animeId, t.episodeId, t.userId));
          if (
            !dest ||
            !areTypingEquivalent(t, dest, {
              srcNaivePolicy: "reject",
              destNaivePolicy: getNaivePolicyForColumn(commentsTsSchema, "comment_typing", "expiresAt"),
              rejectDate: true,
            })
          ) {
            throw new CommentsMigrationError(
              `FALHA DE VALIDAÇÃO PRÉ-COMMIT (comment_typing): Presença (${t.animeId}, ${t.episodeId}, ${t.userId}) ausente ou divergente no destino.`
            );
          }
          stats.validated.typing += 1;
        }

        // Revalidar antes do COMMIT que as proteções de corte no CORE e concorrência no COMMENTS permaneceram ativas durante toda a janela
        await verifyCoreWriteFreeze(coreClient);
        commentsProtection = await verifyCommentsConcurrencyProtection(commentsClient);

        await commentsClient.query("COMMIT");
        log("[comments-data-migrate] Validação pré-commit e transferência confirmadas com sucesso.");
      } catch (txErr) {
        try {
          await commentsClient.query("ROLLBACK");
        } catch {
          /* rollback failure preserved behind original txErr */
        }
        throw txErr;
      }

      log(
        `[comments-data-migrate] Validação de Integridade — Validados: comments=${stats.validated.comments}/${stats.core.comments}, likes=${stats.validated.likes}/${stats.core.likes}, reports=${stats.validated.reports}/${stats.core.reports}, typing=${stats.validated.typing}/${stats.core.typing}.`
      );

      await coreClient.query("ROLLBACK"); // Fecha transação read-only do core

      result = {
        success: true,
        dryRun: false,
        stats,
        protections: {
          coreWriteFreeze: coreFreeze.mode,
          commentsConcurrencyProtection: commentsProtection.mode,
          advisoryLockId: COMMENTS_DATA_MIGRATION_LOCK_ID,
        },
        validation: {
          commentsMatch: stats.validated.comments === stats.core.comments,
          likesMatch: stats.validated.likes === stats.core.likes,
          reportsMatch: stats.validated.reports === stats.core.reports,
          typingMatch: stats.validated.typing === stats.core.typing,
          preCommitVerified: true,
        },
      };
    }
  } catch (err) {
    caughtErr = err;
    errorLog(
      "[comments-data-migrate] Falha na migração de dados:",
      sanitizeErrorMessage(err, [
        coreCreds.cleanApiKey,
        coreCreds.cleanOrgId,
        commentsCreds.cleanApiKey,
        commentsCreds.cleanOrgId,
        coreUrl,
        commentsUrl,
      ])
    );
  } finally {
    if (coreClient) {
      try {
        if (typeof coreClient.query === "function") {
          await coreClient.query("ROLLBACK");
        }
      } catch {
        /* rollback failure ignored on release */
      }
      try {
        if (typeof coreClient.release === "function") {
          coreClient.release();
        }
      } catch (e) {
        if (!cleanupErr) cleanupErr = e;
      }
    }

    if (commentsClient) {
      try {
        if (typeof commentsClient.release === "function") {
          commentsClient.release();
        }
      } catch (e) {
        if (!cleanupErr) cleanupErr = e;
      }
    }

    if (corePool) {
      try {
        if (typeof corePool.end === "function") {
          await corePool.end();
        }
      } catch (e) {
        if (!cleanupErr) cleanupErr = e;
      }
    }

    if (commentsPool) {
      try {
        if (typeof commentsPool.end === "function") {
          await commentsPool.end();
        }
      } catch (e) {
        if (!cleanupErr) cleanupErr = e;
      }
    }
  }

  if (caughtErr) {
    throw caughtErr;
  }
  if (cleanupErr) {
    throw cleanupErr;
  }

  return result;
}

function isMainModule(moduleUrl) {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === fileURLToPath(moduleUrl);
  } catch {
    return false;
  }
}

if (isMainModule(import.meta.url)) {
  console.error("[comments-data-migrate] BLOQUEADO: O banco Neon CORE antigo (DATABASE_URL) foi desativado operacionalmente. Nenhuma conexão, consulta, migration, backfill ou sincronização é permitida.");
  process.exit(1);
  const isDryRun = process.argv.includes("--dry-run");
  runCommentsDataMigration({ dryRun: isDryRun })
    .then((res) => {
      console.log("[comments-data-migrate] Resultado:", JSON.stringify(res, null, 2));
      process.exit(0);
    })
    .catch((err) => {
      console.error(
        "[comments-data-migrate] Erro fatal:",
        sanitizeErrorMessage(err, [
          process.env.NEON_API_KEY_CORE,
          process.env.NEON_ORG_ID_CORE,
          process.env.NEON_API_KEY,
          process.env.NEON_ORG_ID,
          process.env.DATABASE_URL,
          process.env.DATABASE_URL_COMMENTS,
        ])
      );
      process.exit(1);
    });
}
