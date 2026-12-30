/**
 * Browser- and isomorphic-safe extractor and manifest verifier for the complete
 * GitHub Actions artifact ZIP (`kitsu-offline-four-db-plan-<run_id>.zip`).
 *
 * Uses `@zip.js/zip.js` (zero Node.js dependencies, ZIP64 & BlobReader streaming).
 * Named with a hyphen (`-client.ts`) rather than `.client.ts` to comply with
 * TanStack Start's SSR import-protection rules.
 */
import {
  BlobReader,
  TextWriter,
  Uint8ArrayWriter,
  ZipReader,
  configure,
  type Entry,
  type FileEntry,
} from "@zip.js/zip.js";
import {
  FOUR_DB_SLOT_BY_NAME,
  FOUR_DB_TARGET_NAMES,
  type FourDbLogicalName,
  type LocalDbSnapshot,
} from "./turso-four-db-upload";

// Disable zip.js external Web Workers so Vite / Cloudflare Workers builds do not
// require extra worker script URL resolution. SQLite validation itself still runs
// in our dedicated `src/workers/sqlite-validation.worker.ts`.
configure({ useWebWorkers: false });

export const ARTIFACT_MAX_ENTRIES = 250;
export const ARTIFACT_MAX_METADATA_BYTES = 32 * 1024 * 1024; // 32 MiB per JSON/report
export const ARTIFACT_MAX_SQLITE_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB hard guard

const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;

export const ARTIFACT_DB_PREFERRED_BASENAMES: Readonly<Record<FourDbLogicalName, string>> = {
  "hikari-catalog-principal": "staging-catalog.sqlite",
  "hikari-entities": "staging-entities.sqlite",
  "hikari-episodes": "staging-episodes.sqlite",
  "hikari-public-read": "staging-public-read.sqlite",
};

export interface ArtifactManifestSummary {
  found: boolean;
  path: string | null;
  verified: boolean;
  version: number | null;
  generatedAt: string | null;
  sourceFingerprintSha256: string | null;
  stagingDirectory: string | null;
  checkpoint: {
    file: string;
    runId: string;
    sha256: string;
    presentInZip: boolean;
    verified: boolean;
  } | null;
  fts5: {
    integrityCheck: string;
    indexedRows: number;
    expectedRows: number;
    triggersExactMatch: boolean;
  } | null;
  expectedTableCounts: Partial<Record<FourDbLogicalName, Record<string, number>>>;
  databaseChecks: Array<{
    db: FourDbLogicalName;
    manifestFile: string;
    zipPath: string | null;
    expectedSizeBytes: number;
    actualSizeBytes: number | null;
    expectedSha256: string;
    actualSha256: string | null;
    integrityCheck: string;
    sizeMatch: boolean;
    sha256Match: boolean;
    fileMatch: boolean;
    ok: boolean;
  }>;
  companionFiles: string[];
  preparationReportOk: boolean | null;
  errors: string[];
  warnings: string[];
}

export interface ArtifactExtractionProgress {
  phase: "reading-zip" | "verifying-manifest" | "extracting" | "hashing" | "done";
  db?: FourDbLogicalName;
  entryPath?: string;
  loadedBytes?: number;
  totalBytes?: number;
  percent?: number;
  message: string;
}

export interface ExtractedSqliteDatabase {
  db: FourDbLogicalName;
  zipPath: string;
  fileName: string;
  fileSizeBytes: number;
  sha256: string;
  /** FTS5 checks proven by the SHA-256-bound staging manifest. */
  fts5ManifestVerified?: boolean;
  fts5ManifestRowCount?: number;
  buffer: ArrayBuffer;
}

export interface ArtifactZipInspectionResult {
  artifactFileName: string;
  artifactSizeBytes: number;
  entriesCount: number;
  manifest: ArtifactManifestSummary;
  databases: Record<FourDbLogicalName, ExtractedSqliteDatabase | null>;
  ok: boolean;
  errors: string[];
  warnings: string[];
}

interface ParsedStagingManifest {
  version: number;
  generatedAt?: string;
  sourceFingerprintSha256: string;
  stagingDirectory: string;
  checkpoint?: {
    file: string;
    runId: string;
    sha256: string;
  };
  databases: Record<
    FourDbLogicalName,
    {
      file: string;
      sizeBytes: number;
      sha256: string;
      integrityCheck: string;
    }
  >;
  counts?: {
    catalog?: { animes?: number; aliases?: number; idAliases?: number };
    entities?: {
      characters?: number;
      people?: number;
      studios?: number;
      companies?: number;
      animeCharacters?: number;
      characterVoiceActors?: number;
      animeStaff?: number;
      animeStudios?: number;
      animeCompanies?: number;
    };
    episodes?: { seasons?: number; episodes?: number };
    publicRead?: {
      publicAnimeProjection?: number;
      publicAnimeAliasProjection?: number;
      publicEpisodeProjection?: number;
    };
  };
  fts5?: {
    integrityCheck: string;
    indexedRows: number;
    expectedRows: number;
    triggersExactMatch: boolean;
  };
}

/** Validates and normalizes an archive entry path, blocking traversal and unsafe segments. */
export function normalizeZipEntryPath(rawPath: string): string {
  if (!rawPath || rawPath.includes("\0")) {
    throw new Error(`Entrada ZIP com caminho inválido: "${rawPath}".`);
  }
  if (rawPath.includes("\\")) {
    throw new Error(`Entrada ZIP com separador invertido não permitido: "${rawPath}".`);
  }
  if (rawPath.startsWith("/") || /^[A-Za-z]:/.test(rawPath)) {
    throw new Error(`Entrada ZIP com caminho absoluto não permitido: "${rawPath}".`);
  }
  const withoutTrailing = rawPath.replace(/\/+$/, "");
  if (!withoutTrailing) {
    throw new Error(`Entrada ZIP com caminho vazio: "${rawPath}".`);
  }
  const segments = withoutTrailing.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") {
      throw new Error(`Entrada ZIP com travessia de diretório não permitida: "${rawPath}".`);
    }
  }
  return segments.join("/");
}

function getBaseName(path: string): string {
  const parts = path.split("/");
  return parts[parts.length - 1] ?? path;
}

function getDirName(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx < 0 ? "" : path.slice(0, idx);
}

function isSymlinkEntry(entry: Entry): boolean {
  const ext = (entry as Entry & { externalFileAttributes?: number }).externalFileAttributes;
  if (typeof ext !== "number" || ext === 0) return false;
  return ((ext >>> 16) & S_IFMT) === S_IFLNK;
}

function isFileEntry(entry: Entry): entry is FileEntry {
  return !entry.directory && typeof (entry as FileEntry).getData === "function";
}

function toExactArrayBuffer(bytes: Uint8Array<ArrayBuffer>): ArrayBuffer {
  if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
    return bytes.buffer;
  }
  return bytes.slice().buffer;
}

async function computeSha256HexFromBytes(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function parseExpectedTableCounts(
  counts: ParsedStagingManifest["counts"],
): Partial<Record<FourDbLogicalName, Record<string, number>>> {
  if (!counts || typeof counts !== "object") return {};
  const result: Partial<Record<FourDbLogicalName, Record<string, number>>> = {};

  if (counts.catalog) {
    const map: Record<string, number> = {};
    if (typeof counts.catalog.animes === "number") map.catalog_anime = counts.catalog.animes;
    if (typeof counts.catalog.aliases === "number") map.anime_alias = counts.catalog.aliases;
    if (typeof counts.catalog.idAliases === "number") {
      map.catalog_anime_id_alias = counts.catalog.idAliases;
    }
    if (Object.keys(map).length > 0) result["hikari-catalog-principal"] = map;
  }
  if (counts.entities) {
    const map: Record<string, number> = {};
    if (typeof counts.entities.characters === "number") map.catalog_character = counts.entities.characters;
    if (typeof counts.entities.people === "number") map.catalog_person = counts.entities.people;
    if (typeof counts.entities.studios === "number") map.catalog_studio = counts.entities.studios;
    if (typeof counts.entities.companies === "number") map.catalog_company = counts.entities.companies;
    if (typeof counts.entities.animeCharacters === "number") {
      map.anime_character = counts.entities.animeCharacters;
    }
    if (typeof counts.entities.characterVoiceActors === "number") {
      map.character_voice_actor = counts.entities.characterVoiceActors;
    }
    if (typeof counts.entities.animeStaff === "number") map.anime_staff = counts.entities.animeStaff;
    if (typeof counts.entities.animeStudios === "number") map.anime_studio = counts.entities.animeStudios;
    if (typeof counts.entities.animeCompanies === "number") {
      map.anime_company = counts.entities.animeCompanies;
    }
    if (Object.keys(map).length > 0) result["hikari-entities"] = map;
  }
  if (counts.episodes) {
    const map: Record<string, number> = {};
    if (typeof counts.episodes.seasons === "number") map.catalog_season = counts.episodes.seasons;
    if (typeof counts.episodes.episodes === "number") map.catalog_episode = counts.episodes.episodes;
    if (Object.keys(map).length > 0) result["hikari-episodes"] = map;
  }
  if (counts.publicRead) {
    const map: Record<string, number> = {};
    if (typeof counts.publicRead.publicAnimeProjection === "number") {
      map.public_anime_projection = counts.publicRead.publicAnimeProjection;
    }
    if (typeof counts.publicRead.publicAnimeAliasProjection === "number") {
      map.public_anime_alias_projection = counts.publicRead.publicAnimeAliasProjection;
    }
    if (typeof counts.publicRead.publicEpisodeProjection === "number") {
      map.public_episode_projection = counts.publicRead.publicEpisodeProjection;
    }
    if (Object.keys(map).length > 0) result["hikari-public-read"] = map;
  }
  return result;
}

function validateManifestShape(raw: unknown): {
  manifest: ParsedStagingManifest | null;
  errors: string[];
} {
  const errors: string[] = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { manifest: null, errors: ["staging-manifest.json inválido (objeto esperado)."] };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1) {
    errors.push(`Versão não suportada no staging-manifest.json: ${String(obj.version)}.`);
  }
  if (
    typeof obj.sourceFingerprintSha256 !== "string" ||
    !SHA256_HEX_RE.test(obj.sourceFingerprintSha256)
  ) {
    errors.push("sourceFingerprintSha256 ausente ou inválido no staging-manifest.json.");
  }
  if (typeof obj.stagingDirectory !== "string" || !obj.stagingDirectory.trim()) {
    errors.push("stagingDirectory ausente no staging-manifest.json.");
  }

  const dbsRaw = obj.databases;
  if (!dbsRaw || typeof dbsRaw !== "object" || Array.isArray(dbsRaw)) {
    errors.push("Seção databases ausente no staging-manifest.json.");
  } else {
    const dbsObj = dbsRaw as Record<string, unknown>;
    const keys = Object.keys(dbsObj);
    if (keys.length !== FOUR_DB_TARGET_NAMES.length) {
      errors.push(
        `staging-manifest.json deve listar exatamente 4 bancos (encontrados: ${keys.length}).`,
      );
    }
    for (const db of FOUR_DB_TARGET_NAMES) {
      const entry = dbsObj[db];
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        errors.push(`Entrada ausente para ${db} no staging-manifest.json.`);
        continue;
      }
      const e = entry as Record<string, unknown>;
      if (typeof e.file !== "string" || !e.file.trim()) {
        errors.push(`Campo file ausente para ${db} no staging-manifest.json.`);
      }
      if (typeof e.sizeBytes !== "number" || !Number.isInteger(e.sizeBytes) || e.sizeBytes <= 0) {
        errors.push(`Campo sizeBytes inválido para ${db} no staging-manifest.json.`);
      }
      if (typeof e.sha256 !== "string" || !SHA256_HEX_RE.test(e.sha256)) {
        errors.push(`Campo sha256 inválido para ${db} no staging-manifest.json.`);
      }
      if (e.integrityCheck !== "ok") {
        errors.push(
          `integrityCheck reprovado para ${db} no staging-manifest.json: ${String(e.integrityCheck)}.`,
        );
      }
    }
  }

  if (obj.checkpoint !== undefined) {
    if (!obj.checkpoint || typeof obj.checkpoint !== "object" || Array.isArray(obj.checkpoint)) {
      errors.push("Seção checkpoint inválida no staging-manifest.json.");
    } else {
      const cp = obj.checkpoint as Record<string, unknown>;
      if (
        typeof cp.file !== "string" ||
        !cp.file.trim() ||
        cp.file.includes("/") ||
        cp.file.includes("\\") ||
        cp.file.includes("..")
      ) {
        errors.push("Referência checkpoint.file inválida no staging-manifest.json.");
      }
      if (typeof cp.runId !== "string" || !cp.runId.trim()) {
        errors.push("Campo checkpoint.runId ausente no staging-manifest.json.");
      }
      if (typeof cp.sha256 !== "string" || !SHA256_HEX_RE.test(cp.sha256)) {
        errors.push("Campo checkpoint.sha256 inválido no staging-manifest.json.");
      }
    }
  }

  if (errors.length > 0) {
    return { manifest: null, errors };
  }
  return { manifest: obj as unknown as ParsedStagingManifest, errors: [] };
}

/**
 * Compares row counts from the sql.js worker against expected counts from `staging-manifest.json`.
 * Returns human-readable mismatch errors (empty array when all match or manifest has no counts).
 */
export function verifySnapshotCountsAgainstManifest(
  db: FourDbLogicalName,
  snapshot: LocalDbSnapshot,
  manifest: ArtifactManifestSummary | null,
): string[] {
  if (!manifest?.found) return [];
  const expected = manifest.expectedTableCounts[db];
  if (!expected) return [];
  const mismatches: string[] = [];
  for (const [table, expectedCount] of Object.entries(expected)) {
    const actualCount = snapshot.rowCounts[table];
    if (typeof actualCount !== "number") {
      mismatches.push(`${db}.${table}: tabela ausente para conferência com o manifesto.`);
    } else if (actualCount !== expectedCount) {
      mismatches.push(
        `${db}.${table}: contagem divergente do manifesto (arquivo=${actualCount}, manifesto=${expectedCount}).`,
      );
    }
  }
  return mismatches;
}

/**
 * Opens the artifact ZIP via BlobReader, validates archive paths and manifest integrity,
 * and invokes `onDatabaseExtracted` sequentially per DB so callers can immediately
 * transfer each ArrayBuffer into the SQLite Web Worker without holding all four
 * decompressed copies on the main thread at once.
 */
export async function extractAndVerifyArtifactZip(
  file: Blob & { name?: string },
  options: {
    onProgress?: (progress: ArtifactExtractionProgress) => void;
    onDatabaseExtracted?: (extracted: ExtractedSqliteDatabase) => Promise<void>;
    keepBuffers?: boolean;
  } = {},
): Promise<ArtifactZipInspectionResult> {
  const artifactFileName = file.name ?? "artifact.zip";
  const artifactSizeBytes = file.size;
  const errors: string[] = [];
  const warnings: string[] = [];
  const companionFiles: string[] = [];

  const databases: Record<FourDbLogicalName, ExtractedSqliteDatabase | null> = {
    "hikari-catalog-principal": null,
    "hikari-entities": null,
    "hikari-episodes": null,
    "hikari-public-read": null,
  };

  const manifestSummary: ArtifactManifestSummary = {
    found: false,
    path: null,
    verified: false,
    version: null,
    generatedAt: null,
    sourceFingerprintSha256: null,
    stagingDirectory: null,
    checkpoint: null,
    fts5: null,
    expectedTableCounts: {},
    databaseChecks: [],
    companionFiles,
    preparationReportOk: null,
    errors: [],
    warnings: [],
  };

  options.onProgress?.({
    phase: "reading-zip",
    message: `Lendo estrutura do artefato "${artifactFileName}"...`,
  });

  const reader = new ZipReader(new BlobReader(file));
  try {
    const rawEntries = await reader.getEntries();
    if (rawEntries.length === 0) {
      throw new Error("O arquivo ZIP está vazio.");
    }
    if (rawEntries.length > ARTIFACT_MAX_ENTRIES) {
      throw new Error(
        `O ZIP contém entradas demais (${rawEntries.length} > ${ARTIFACT_MAX_ENTRIES}).`,
      );
    }

    const fileEntriesByPath = new Map<string, FileEntry>();
    for (const entry of rawEntries) {
      const normalized = normalizeZipEntryPath(entry.filename);
      if (isSymlinkEntry(entry)) {
        throw new Error(`Link simbólico não permitido no ZIP: "${normalized}".`);
      }
      if (entry.encrypted) {
        throw new Error(`Entrada criptografada não suportada no ZIP: "${normalized}".`);
      }
      if (entry.directory) continue;
      if (!isFileEntry(entry)) continue;
      if (fileEntriesByPath.has(normalized)) {
        throw new Error(`Entrada duplicada detectada no ZIP: "${normalized}".`);
      }
      fileEntriesByPath.set(normalized, entry);
    }

    const allPaths = Array.from(fileEntriesByPath.keys()).sort();

    // Locate companion metadata files (manifest, reports, estimates, dry-run plan)
    const manifestCandidates = allPaths.filter(
      (p) => getBaseName(p).toLowerCase() === "staging-manifest.json",
    );
    let manifestEntryPath: string | null = null;
    if (manifestCandidates.length === 1) {
      manifestEntryPath = manifestCandidates[0]!;
    } else if (manifestCandidates.length > 1) {
      const preferred = manifestCandidates.find(
        (p) => p === "artifacts/kitsu-offline-four-db-plan/staging-manifest.json",
      );
      if (preferred) {
        manifestEntryPath = preferred;
        warnings.push(
          `Múltiplos staging-manifest.json encontrados; utilizando "${preferred}".`,
        );
      } else {
        errors.push(
          `Múltiplos staging-manifest.json ambíguos encontrados: ${manifestCandidates.join(", ")}.`,
        );
      }
    }

    for (const p of allPaths) {
      const base = getBaseName(p).toLowerCase();
      if (
        base === "staging-manifest.json" ||
        base === "checkpoint.json" ||
        base === "preparation-report.json" ||
        base === "payload-estimates.json" ||
        base === "dry-run-plan.json" ||
        base === "existing-counts.json" ||
        base === "verified-backup-manifest.json"
      ) {
        companionFiles.push(p);
      }
    }

    // Read and validate staging-manifest.json if present
    let parsedManifest: ParsedStagingManifest | null = null;
    if (manifestEntryPath) {
      options.onProgress?.({
        phase: "verifying-manifest",
        entryPath: manifestEntryPath,
        message: "Validando staging-manifest.json do artefato...",
      });
      const entry = fileEntriesByPath.get(manifestEntryPath)!;
      if (entry.uncompressedSize > ARTIFACT_MAX_METADATA_BYTES) {
        errors.push(`staging-manifest.json excede o limite permitido (${entry.uncompressedSize} bytes).`);
      } else {
        const text = await entry.getData(new TextWriter());
        let json: unknown;
        try {
          json = JSON.parse(text);
        } catch {
          errors.push("staging-manifest.json não é um JSON válido.");
        }
        if (json !== undefined) {
          const validated = validateManifestShape(json);
          if (validated.errors.length > 0) {
            errors.push(...validated.errors);
          } else if (validated.manifest) {
            parsedManifest = validated.manifest;
            manifestSummary.found = true;
            manifestSummary.path = manifestEntryPath;
            manifestSummary.version = parsedManifest.version;
            manifestSummary.generatedAt =
              typeof parsedManifest.generatedAt === "string" ? parsedManifest.generatedAt : null;
            manifestSummary.sourceFingerprintSha256 = parsedManifest.sourceFingerprintSha256;
            manifestSummary.stagingDirectory = parsedManifest.stagingDirectory;
            manifestSummary.expectedTableCounts = parseExpectedTableCounts(parsedManifest.counts);
            if (parsedManifest.fts5) {
              manifestSummary.fts5 = {
                integrityCheck: parsedManifest.fts5.integrityCheck,
                indexedRows: parsedManifest.fts5.indexedRows,
                expectedRows: parsedManifest.fts5.expectedRows,
                triggersExactMatch: parsedManifest.fts5.triggersExactMatch,
              };
              if (parsedManifest.fts5.integrityCheck !== "ok") {
                errors.push(
                  `FTS5 integrityCheck reprovado no manifesto: ${parsedManifest.fts5.integrityCheck}.`,
                );
              }
              if (parsedManifest.fts5.triggersExactMatch !== true) {
                errors.push("Manifesto indica divergência nos triggers FTS5.");
              }
            }

            // Verify checkpoint.json if referenced by manifest
            if (parsedManifest.checkpoint) {
              const cpRef = parsedManifest.checkpoint;
              const manifestDir = getDirName(manifestEntryPath);
              const expectedCpPath = manifestDir ? `${manifestDir}/${cpRef.file}` : cpRef.file;
              const cpEntry =
                fileEntriesByPath.get(expectedCpPath) ??
                allPaths
                  .filter((p) => getBaseName(p).toLowerCase() === cpRef.file.toLowerCase())
                  .map((p) => fileEntriesByPath.get(p)!)
                  .at(0) ??
                null;

              if (!cpEntry) {
                warnings.push(
                  `Arquivo de checkpoint "${cpRef.file}" referenciado no manifesto não foi encontrado no ZIP.`,
                );
                manifestSummary.checkpoint = {
                  file: cpRef.file,
                  runId: cpRef.runId,
                  sha256: cpRef.sha256,
                  presentInZip: false,
                  verified: false,
                };
              } else if (cpEntry.uncompressedSize > ARTIFACT_MAX_METADATA_BYTES) {
                errors.push(`Arquivo de checkpoint excede o limite (${cpEntry.uncompressedSize} bytes).`);
                manifestSummary.checkpoint = {
                  file: cpRef.file,
                  runId: cpRef.runId,
                  sha256: cpRef.sha256,
                  presentInZip: true,
                  verified: false,
                };
              } else {
                const cpBytes = await cpEntry.getData(new Uint8ArrayWriter());
                const cpSha = await computeSha256HexFromBytes(cpBytes);
                let cpVerified = cpSha.toLowerCase() === cpRef.sha256.toLowerCase();
                if (!cpVerified) {
                  errors.push(
                    `SHA-256 do checkpoint "${cpRef.file}" não confere com o staging-manifest.json.`,
                  );
                } else {
                  try {
                    const cpJson = JSON.parse(new TextDecoder().decode(cpBytes)) as Record<
                      string,
                      unknown
                    >;
                    if (cpJson.runId !== cpRef.runId) {
                      cpVerified = false;
                      errors.push(
                        `runId do checkpoint ("${String(cpJson.runId)}") diverge do manifesto ("${cpRef.runId}").`,
                      );
                    }
                    if (
                      typeof cpJson.sourceFingerprintSha256 === "string" &&
                      cpJson.sourceFingerprintSha256.toLowerCase() !==
                        parsedManifest.sourceFingerprintSha256.toLowerCase()
                    ) {
                      cpVerified = false;
                      errors.push(
                        "sourceFingerprintSha256 do checkpoint diverge do staging-manifest.json.",
                      );
                    }
                  } catch {
                    cpVerified = false;
                    errors.push(`Arquivo de checkpoint "${cpRef.file}" não é um JSON válido.`);
                  }
                }
                manifestSummary.checkpoint = {
                  file: cpRef.file,
                  runId: cpRef.runId,
                  sha256: cpRef.sha256,
                  presentInZip: true,
                  verified: cpVerified,
                };
              }
            }
          }
        }
      }
    } else {
      warnings.push(
        "staging-manifest.json não encontrado no ZIP. A integridade estrutural continuará sendo validada pelo worker sql.js.",
      );
    }

    // Optional preparation-report.json health check
    const prepReportPath = allPaths.find(
      (p) => getBaseName(p).toLowerCase() === "preparation-report.json",
    );
    if (prepReportPath) {
      const prepEntry = fileEntriesByPath.get(prepReportPath)!;
      if (prepEntry.uncompressedSize <= ARTIFACT_MAX_METADATA_BYTES) {
        try {
          const prepText = await prepEntry.getData(new TextWriter());
          const prepJson = JSON.parse(prepText) as Record<string, unknown>;
          if (typeof prepJson.ok === "boolean") {
            manifestSummary.preparationReportOk = prepJson.ok;
            if (!prepJson.ok) {
              errors.push("preparation-report.json do artefato indica erros na preparação offline (ok=false).");
            }
          }
        } catch {
          warnings.push("Não foi possível interpretar preparation-report.json.");
        }
      }
    }

    // Locate the four SQLite database files inside the ZIP
    const dbPaths: Record<FourDbLogicalName, string | null> = {
      "hikari-catalog-principal": null,
      "hikari-entities": null,
      "hikari-episodes": null,
      "hikari-public-read": null,
    };

    for (const db of FOUR_DB_TARGET_NAMES) {
      const slot = FOUR_DB_SLOT_BY_NAME[db];
      const accepted = new Set(slot.acceptedFileNames.map((n) => n.toLowerCase()));
      const candidates = allPaths.filter((p) => accepted.has(getBaseName(p).toLowerCase()));

      if (candidates.length === 0) {
        errors.push(
          `Arquivo SQLite ausente no ZIP para ${db} (esperado ${slot.acceptedFileNames.join(" ou ")}).`,
        );
        continue;
      }

      if (candidates.length > 1) {
        const preferred = candidates.find(
          (p) => p === `hikari-offline-staging/${ARTIFACT_DB_PREFERRED_BASENAMES[db]}`,
        );
        if (preferred) {
          dbPaths[db] = preferred;
          warnings.push(`Múltiplos SQLite encontrados para ${db}; utilizando "${preferred}".`);
        } else {
          errors.push(
            `Múltiplos arquivos SQLite ambíguos para ${db}: ${candidates.join(", ")}.`,
          );
          continue;
        }
      } else {
        dbPaths[db] = candidates[0]!;
      }
    }

    // Extract, hash, verify against manifest, and hand off each SQLite sequentially
    for (const db of FOUR_DB_TARGET_NAMES) {
      const zipPath = dbPaths[db];
      const manifestDb = parsedManifest?.databases[db] ?? null;
      if (!zipPath) {
        if (manifestDb) {
          manifestSummary.databaseChecks.push({
            db,
            manifestFile: manifestDb.file,
            zipPath: null,
            expectedSizeBytes: manifestDb.sizeBytes,
            actualSizeBytes: null,
            expectedSha256: manifestDb.sha256,
            actualSha256: null,
            integrityCheck: manifestDb.integrityCheck,
            sizeMatch: false,
            sha256Match: false,
            fileMatch: false,
            ok: false,
          });
        }
        continue;
      }

      const entry = fileEntriesByPath.get(zipPath)!;
      if (entry.uncompressedSize > ARTIFACT_MAX_SQLITE_BYTES) {
        errors.push(
          `${zipPath} excede o limite máximo suportado (${entry.uncompressedSize} bytes).`,
        );
        continue;
      }

      const baseName = getBaseName(zipPath);
      options.onProgress?.({
        phase: "extracting",
        db,
        entryPath: zipPath,
        loadedBytes: 0,
        totalBytes: entry.uncompressedSize,
        percent: 0,
        message: `Extraindo ${baseName} para ${db}...`,
      });

      const bytes = await entry.getData(new Uint8ArrayWriter(), {
        onprogress: async (progress: number, total: number) => {
          const pct = total > 0 ? Math.min(100, Math.round((progress / total) * 100)) : 0;
          options.onProgress?.({
            phase: "extracting",
            db,
            entryPath: zipPath,
            loadedBytes: progress,
            totalBytes: total,
            percent: pct,
            message: `Extraindo ${baseName} (${pct}%)...`,
          });
        },
      });

      options.onProgress?.({
        phase: "hashing",
        db,
        entryPath: zipPath,
        percent: 100,
        message: `Calculando SHA-256 de ${baseName}...`,
      });

      const sha256 = await computeSha256HexFromBytes(bytes);
      const actualSizeBytes = bytes.byteLength;

      const manifestBaseName = manifestDb
        ? getBaseName(manifestDb.file.replace(/\\/g, "/"))
        : null;
      const fileMatch =
        manifestBaseName !== null &&
        manifestBaseName.toLowerCase() === baseName.toLowerCase();
      const sizeMatch = manifestDb !== null && actualSizeBytes === manifestDb.sizeBytes;
      const sha256Match =
        manifestDb !== null && sha256.toLowerCase() === manifestDb.sha256.toLowerCase();

      if (manifestDb) {
        const dbOk = fileMatch && sizeMatch && sha256Match && manifestDb.integrityCheck === "ok";

        manifestSummary.databaseChecks.push({
          db,
          manifestFile: manifestDb.file,
          zipPath,
          expectedSizeBytes: manifestDb.sizeBytes,
          actualSizeBytes,
          expectedSha256: manifestDb.sha256,
          actualSha256: sha256,
          integrityCheck: manifestDb.integrityCheck,
          sizeMatch,
          sha256Match,
          fileMatch,
          ok: dbOk,
        });

        if (!fileMatch) {
          errors.push(
            `${db}: nome do arquivo no ZIP ("${baseName}") diverge do manifesto ("${manifestDb.file}").`,
          );
        }
        if (!sizeMatch) {
          errors.push(
            `${db}: tamanho de "${baseName}" diverge do manifesto (${actualSizeBytes} vs ${manifestDb.sizeBytes} bytes).`,
          );
        }
        if (!sha256Match) {
          errors.push(
            `${db}: SHA-256 de "${baseName}" diverge do staging-manifest.json (arquivo possivelmente corrompido ou alterado).`,
          );
        }
      }

      const extracted: ExtractedSqliteDatabase = {
        db,
        zipPath,
        fileName: baseName,
        fileSizeBytes: actualSizeBytes,
        sha256,
        fts5ManifestVerified:
          db === "hikari-catalog-principal" &&
          manifestDb?.integrityCheck === "ok" &&
          fileMatch &&
          sizeMatch &&
          sha256Match &&
          parsedManifest?.fts5?.integrityCheck === "ok" &&
          parsedManifest.fts5.triggersExactMatch === true &&
          typeof parsedManifest.fts5.indexedRows === "number" &&
          typeof parsedManifest.fts5.expectedRows === "number" &&
          parsedManifest.fts5.indexedRows === parsedManifest.fts5.expectedRows,
        fts5ManifestRowCount:
          db === "hikari-catalog-principal" &&
          parsedManifest?.fts5?.integrityCheck === "ok" &&
          parsedManifest.fts5.triggersExactMatch === true &&
          typeof parsedManifest.fts5.indexedRows === "number" &&
          typeof parsedManifest.fts5.expectedRows === "number" &&
          parsedManifest.fts5.indexedRows === parsedManifest.fts5.expectedRows
            ? parsedManifest.fts5.indexedRows
            : undefined,
        buffer: toExactArrayBuffer(bytes),
      };

      if (options.onDatabaseExtracted) {
        await options.onDatabaseExtracted(extracted);
      }

      if (options.keepBuffers ?? !options.onDatabaseExtracted) {
        databases[db] = extracted;
      } else {
        // Release reference so GC can reclaim main-thread RAM once transferred to the worker.
        databases[db] = {
          ...extracted,
          buffer: new ArrayBuffer(0),
        };
      }
    }

    manifestSummary.errors = [...errors];
    manifestSummary.warnings = [...warnings];
    manifestSummary.verified =
      manifestSummary.found &&
      errors.length === 0 &&
      manifestSummary.databaseChecks.length === FOUR_DB_TARGET_NAMES.length &&
      manifestSummary.databaseChecks.every((c) => c.ok) &&
      (manifestSummary.checkpoint === null || manifestSummary.checkpoint.verified);

    options.onProgress?.({
      phase: "done",
      percent: 100,
      message:
        errors.length === 0
          ? "Extração do artefato ZIP concluída."
          : `Extração concluída com ${errors.length} impedimento(s).`,
    });

    return {
      artifactFileName,
      artifactSizeBytes,
      entriesCount: fileEntriesByPath.size,
      manifest: manifestSummary,
      databases,
      ok: errors.length === 0,
      errors,
      warnings,
    };
  } finally {
    await reader.close();
  }
}


/**
 * Extracts exactly one catalog SQLite from a standalone catalog ZIP. This is
 * intentionally separate from the complete four-database artifact parser.
 */
export async function extractSingleCatalogSqlite(file: File): Promise<{
  fileName: string;
  fileSizeBytes: number;
  buffer: ArrayBuffer;
}> {
  if (!file.size) throw new Error("O arquivo ZIP do catálogo está vazio.");
  const reader = new ZipReader(new BlobReader(file));
  try {
    const entries = await reader.getEntries();
    if (!entries.length) throw new Error("O arquivo ZIP do catálogo não contém arquivos.");
    if (entries.length > ARTIFACT_MAX_ENTRIES) {
      throw new Error("O ZIP do catálogo contém entradas demais para validação segura.");
    }

    const candidates: Array<{ path: string; entry: FileEntry }> = [];
    for (const entry of entries) {
      const normalized = normalizeZipEntryPath(entry.filename);
      if (isSymlinkEntry(entry)) {
        throw new Error("Link simbólico não permitido no ZIP: " + normalized);
      }
      if (entry.encrypted) {
        throw new Error("Entrada criptografada não suportada no ZIP: " + normalized);
      }
      if (entry.directory || !isFileEntry(entry)) continue;
      const basename = normalized.split("/").pop()?.toLowerCase() ?? "";
      if (!/\.(?:db|sqlite|sqlite3)$/.test(basename)) continue;
      if (entry.uncompressedSize <= 0 || entry.uncompressedSize > ARTIFACT_MAX_SQLITE_BYTES) {
        throw new Error("Tamanho inválido para o SQLite do catálogo: " + normalized);
      }
      candidates.push({ path: normalized, entry });
    }

    const catalogCandidates = candidates.filter(({ path: entryPath }) => {
      const basename = entryPath.split("/").pop()?.toLowerCase() ?? "";
      return basename === "catalog.db" ||
        basename === "staging-catalog.sqlite" ||
        basename.includes("catalog");
    });
    const selected = catalogCandidates.length === 1
      ? catalogCandidates[0]
      : catalogCandidates.length === 0 && candidates.length === 1
        ? candidates[0]
        : null;

    if (!selected) {
      throw new Error(
        catalogCandidates.length > 1
          ? "O ZIP contém mais de um SQLite com nome de catálogo; selecione um arquivo SQLite individual."
          : "Não foi encontrado um único SQLite de catálogo no ZIP.",
      );
    }

    const bytes = await selected.entry.getData(new Uint8ArrayWriter());
    const sqliteMagic = new TextEncoder().encode("SQLite format 3\0");
    if (
      bytes.byteLength < sqliteMagic.byteLength ||
      sqliteMagic.some((value, index) => bytes[index] !== value)
    ) {
      throw new Error("O arquivo identificado como catálogo não possui cabeçalho SQLite 3 válido.");
    }

    return {
      fileName: selected.path.split("/").pop() ?? "catalog.db",
      fileSizeBytes: bytes.byteLength,
      buffer: toExactArrayBuffer(bytes),
    };
  } finally {
    await reader.close();
  }
}
