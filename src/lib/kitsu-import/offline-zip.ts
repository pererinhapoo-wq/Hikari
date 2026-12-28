import { createHash } from "node:crypto";
import { createReadStream, openSync, readSync, closeSync, statSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, normalize, resolve, sep } from "node:path";
import { inflateRawSync } from "node:zlib";
import { createInterface } from "node:readline";

export interface ZipEntryInfo {
  name: string;
  compressionMethod: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
  generalPurposeBitFlag: number;
  externalAttributes: number;
}

export interface ZipValidationOptions {
  maxEntries?: number;
  maxEntryBytes?: number;
  maxTotalBytes?: number;
}

export interface VerifiedZipResult {
  archivePath: string;
  extractedDir: string;
  entries: Array<{ name: string; sizeBytes: number; crc32: string; sha256: string }>;
  totalBytes: number;
}

export interface JsonlVerificationResult<T = unknown> {
  filePath: string;
  lineCount: number;
  byteSize: number;
  sha256: string;
  records: T[];
}

const DEFAULT_MAX_ENTRIES = 1_000;
const DEFAULT_MAX_ENTRY_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB
const DEFAULT_MAX_TOTAL_BYTES = 4 * 1024 * 1024 * 1024; // 4 GiB
const EOCD_SIGNATURE = 0x06054b50;
const CD_SIGNATURE = 0x02014b50;
const LOCAL_HEADER_SIGNATURE = 0x04034b50;
const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;
const MAX_EOCD_COMMENT_BYTES = 65_535;
const EOCD_MIN_BYTES = 22;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function computeCrc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ buffer[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function formatCrc32Hex(crc: number): string {
  return (crc >>> 0).toString(16).padStart(8, "0");
}

export function sanitizeArchiveEntryPath(rawName: string): string {
  if (!rawName || rawName.includes("\0")) {
    throw new Error(`Nome de entrada ZIP inválido: ${JSON.stringify(rawName)}`);
  }
  const unified = rawName.replace(/\\/g, "/");
  if (isAbsolute(unified) || unified.startsWith("/") || /^[a-zA-Z]:/.test(unified)) {
    throw new Error(`Caminho absoluto rejeitado no ZIP: ${rawName}`);
  }
  const normalized = normalize(unified).replace(/\\/g, "/");
  if (
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.includes("/../") ||
    normalized.endsWith("/..")
  ) {
    throw new Error(`Tentativa de path traversal rejeitada no ZIP: ${rawName}`);
  }
  return normalized.replace(/^\.\//, "");
}

function readExact(fd: number, length: number, position: number): Buffer {
  const buf = Buffer.allocUnsafe(length);
  let totalRead = 0;
  while (totalRead < length) {
    const bytesRead = readSync(fd, buf, totalRead, length - totalRead, position + totalRead);
    if (bytesRead <= 0) {
      throw new Error(`Arquivo ZIP truncado ao ler ${length} bytes na posição ${position}.`);
    }
    totalRead += bytesRead;
  }
  return buf;
}

function parseZipCentralDirectory(fd: number, fileSize: number, maxEntries: number): ZipEntryInfo[] {
  if (fileSize < EOCD_MIN_BYTES) {
    throw new Error(`Arquivo ZIP inválido ou truncado (${fileSize} bytes).`);
  }
  const tailSize = Math.min(fileSize, EOCD_MIN_BYTES + MAX_EOCD_COMMENT_BYTES);
  const tailOffset = fileSize - tailSize;
  const tail = readExact(fd, tailSize, tailOffset);

  let eocdPosInTail = -1;
  for (let i = tail.length - EOCD_MIN_BYTES; i >= 0; i -= 1) {
    if (tail.readUInt32LE(i) === EOCD_SIGNATURE) {
      const commentLength = tail.readUInt16LE(i + 20);
      if (i + EOCD_MIN_BYTES + commentLength === tail.length) {
        eocdPosInTail = i;
        break;
      }
    }
  }
  if (eocdPosInTail < 0) {
    throw new Error("Assinatura End of Central Directory (EOCD) não encontrada no ZIP.");
  }

  const diskNumber = tail.readUInt16LE(eocdPosInTail + 4);
  const cdDiskNumber = tail.readUInt16LE(eocdPosInTail + 6);
  if (diskNumber !== 0 || cdDiskNumber !== 0) {
    throw new Error("ZIP multi-volume não suportado.");
  }
  const entryCount = tail.readUInt16LE(eocdPosInTail + 10);
  const cdSize = tail.readUInt32LE(eocdPosInTail + 12);
  const cdOffset = tail.readUInt32LE(eocdPosInTail + 16);

  if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error("Formato ZIP64 não suportado neste validador offline; extraia o diretório localmente ou divida o arquivo.");
  }
  if (entryCount > maxEntries) {
    throw new Error(`ZIP excede o limite de entradas (${entryCount} > ${maxEntries}).`);
  }
  if (cdOffset + cdSize > fileSize) {
    throw new Error("Central Directory do ZIP aponta além do fim do arquivo (ZIP corrompido/truncado).");
  }

  const cd = readExact(fd, cdSize, cdOffset);
  const entries: ZipEntryInfo[] = [];
  let cursor = 0;

  for (let i = 0; i < entryCount; i += 1) {
    if (cursor + 46 > cd.length || cd.readUInt32LE(cursor) !== CD_SIGNATURE) {
      throw new Error(`Entrada inválida no Central Directory do ZIP (índice ${i}).`);
    }
    const generalPurposeBitFlag = cd.readUInt16LE(cursor + 8);
    const compressionMethod = cd.readUInt16LE(cursor + 10);
    const crc32 = cd.readUInt32LE(cursor + 16);
    const compressedSize = cd.readUInt32LE(cursor + 20);
    const uncompressedSize = cd.readUInt32LE(cursor + 24);
    const nameLen = cd.readUInt16LE(cursor + 28);
    const extraLen = cd.readUInt16LE(cursor + 30);
    const commentLen = cd.readUInt16LE(cursor + 32);
    const externalAttributes = cd.readUInt32LE(cursor + 38);
    const localHeaderOffset = cd.readUInt32LE(cursor + 42);

    const recordEnd = cursor + 46 + nameLen + extraLen + commentLen;
    if (recordEnd > cd.length) {
      throw new Error(`Metadados truncados no Central Directory do ZIP (índice ${i}).`);
    }

    const name = cd.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");
    entries.push({
      name,
      compressionMethod,
      crc32,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      generalPurposeBitFlag,
      externalAttributes,
    });
    cursor = recordEnd;
  }

  return entries;
}

/**
 * Valida e extrai um artefato ZIP usando apenas módulos nativos do Node.js.
 * Verifica EOCD, Central Directory, cabeçalhos locais, CRC-32, ausência de
 * path traversal, symlinks, criptografia e limites contra zip bombs.
 */
export function validateAndExtractZip(
  archivePath: string,
  targetDir: string,
  options: ZipValidationOptions = {},
): VerifiedZipResult {
  const absArchive = resolve(archivePath);
  if (!existsSync(absArchive)) {
    throw new Error(`Arquivo ZIP não encontrado: ${absArchive}`);
  }
  const st = statSync(absArchive);
  if (!st.isFile()) {
    throw new Error(`Caminho não é um arquivo ZIP regular: ${absArchive}`);
  }

  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const maxEntryBytes = options.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES;
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
  const absTargetDir = resolve(targetDir);
  mkdirSync(absTargetDir, { recursive: true });

  const fd = openSync(absArchive, "r");
  const extractedEntries: VerifiedZipResult["entries"] = [];
  let totalBytes = 0;

  try {
    const entries = parseZipCentralDirectory(fd, st.size, maxEntries);
    const seenNormalizedNames = new Set<string>();

    for (const entry of entries) {
      const safeName = sanitizeArchiveEntryPath(entry.name);
      if ((entry.generalPurposeBitFlag & 0x01) !== 0) {
        throw new Error(`Entrada ZIP criptografada não permitida: ${safeName}`);
      }
      const unixMode = (entry.externalAttributes >>> 16) & 0xffff;
      if ((unixMode & S_IFMT) === S_IFLNK) {
        throw new Error(`Symlink rejeitado no ZIP: ${safeName}`);
      }
      if (safeName.endsWith("/") || safeName === "" || safeName === ".") {
        continue;
      }
      if (seenNormalizedNames.has(safeName)) {
        throw new Error(`Entrada duplicada no ZIP: ${safeName}`);
      }
      seenNormalizedNames.add(safeName);

      if (entry.uncompressedSize > maxEntryBytes) {
        throw new Error(`Entrada ZIP excede tamanho máximo (${safeName}: ${entry.uncompressedSize} bytes).`);
      }
      totalBytes += entry.uncompressedSize;
      if (totalBytes > maxTotalBytes) {
        throw new Error(`ZIP excede o limite total descompactado (${totalBytes} > ${maxTotalBytes} bytes).`);
      }
      if (entry.compressionMethod !== 0 && entry.compressionMethod !== 8) {
        throw new Error(`Método de compressão ZIP não suportado (${entry.compressionMethod}) em ${safeName}.`);
      }

      if (entry.localHeaderOffset + 30 > st.size) {
        throw new Error(`Cabeçalho local truncado no ZIP para ${safeName}.`);
      }
      const localHeader = readExact(fd, 30, entry.localHeaderOffset);
      if (localHeader.readUInt32LE(0) !== LOCAL_HEADER_SIGNATURE) {
        throw new Error(`Assinatura de cabeçalho local inválida no ZIP para ${safeName}.`);
      }
      const localNameLen = localHeader.readUInt16LE(26);
      const localExtraLen = localHeader.readUInt16LE(28);
      const dataStart = entry.localHeaderOffset + 30 + localNameLen + localExtraLen;
      if (dataStart + entry.compressedSize > st.size) {
        throw new Error(`Dados comprimidos truncados no ZIP para ${safeName}.`);
      }

      const compressed = entry.compressedSize > 0
        ? readExact(fd, entry.compressedSize, dataStart)
        : Buffer.alloc(0);

      let uncompressed: Buffer;
      if (entry.compressionMethod === 0) {
        uncompressed = compressed;
      } else {
        try {
          uncompressed = inflateRawSync(compressed, { maxOutputLength: maxEntryBytes });
        } catch (err) {
          throw new Error(
            `Falha ao descompactar ${safeName} no ZIP: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      if (uncompressed.length !== entry.uncompressedSize) {
        throw new Error(
          `Tamanho descompactado divergente em ${safeName}: esperado=${entry.uncompressedSize}, obtido=${uncompressed.length}.`,
        );
      }

      const actualCrc = computeCrc32(uncompressed);
      if (actualCrc !== entry.crc32) {
        throw new Error(
          `CRC-32 inválido em ${safeName}: esperado=${formatCrc32Hex(entry.crc32)}, obtido=${formatCrc32Hex(actualCrc)}.`,
        );
      }

      const outPath = resolve(absTargetDir, safeName);
      const outPrefix = absTargetDir.endsWith(sep) ? absTargetDir : `${absTargetDir}${sep}`;
      if (!outPath.startsWith(outPrefix)) {
        throw new Error(`Caminho de saída escapa do diretório de extração: ${safeName}`);
      }
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, uncompressed);

      const sha256 = createHash("sha256").update(uncompressed).digest("hex");
      extractedEntries.push({
        name: safeName,
        sizeBytes: uncompressed.length,
        crc32: formatCrc32Hex(actualCrc),
        sha256,
      });
    }
  } finally {
    closeSync(fd);
  }

  return {
    archivePath: absArchive,
    extractedDir: absTargetDir,
    entries: extractedEntries,
    totalBytes,
  };
}

/**
 * Resolve um artefato exportado que pode ser um arquivo .zip ou um diretório
 * já extraído. Se o artefato contiver um único subdiretório contendo
 * manifest.json, desce automaticamente para esse diretório.
 */
export function resolveArtifactDirectory(
  inputPath: string,
  extractBaseDir: string,
  label: string,
): { dir: string; zipValidation: VerifiedZipResult | null } {
  const absInput = resolve(inputPath);
  if (!existsSync(absInput)) {
    throw new Error(`Artefato ${label} não encontrado: ${absInput}`);
  }
  const st = statSync(absInput);
  if (st.isDirectory()) {
    return { dir: findManifestRoot(absInput, label), zipValidation: null };
  }
  if (!st.isFile()) {
    throw new Error(`Caminho de artefato ${label} inválido: ${absInput}`);
  }
  const extractDir = join(extractBaseDir, label);
  const zipValidation = validateAndExtractZip(absInput, extractDir);
  return { dir: findManifestRoot(extractDir, label), zipValidation };
}

function findManifestRoot(rootDir: string, label: string): string {
  const direct = join(rootDir, "manifest.json");
  if (existsSync(direct)) return rootDir;
  throw new Error(`manifest.json não encontrado na raiz do artefato ${label}: ${rootDir}`);
}

export function computeFileSha256(filePath: string): Promise<{ sha256: string; byteSize: number }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const hash = createHash("sha256");
    let byteSize = 0;
    const stream = createReadStream(filePath);
    stream.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      byteSize += buf.length;
      hash.update(buf);
    });
    stream.on("error", rejectPromise);
    stream.on("end", () => {
      resolvePromise({ sha256: hash.digest("hex"), byteSize });
    });
  });
}

/**
 * Faz streaming de um arquivo JSONL calculando SHA-256 exato dos bytes,
 * validando JSON em todas as linhas não vazias e invocando o callback.
 */
export async function streamAndVerifyJsonl<T = unknown>(
  filePath: string,
  expectedSha256: string,
  onRecord: (record: T, lineNumber: number) => void | Promise<void>,
  options: { label?: string } = {},
): Promise<{ lineCount: number; byteSize: number; sha256: string }> {
  const label = options.label ?? filePath;
  const absPath = resolve(filePath);
  if (!existsSync(absPath)) {
    throw new Error(`Arquivo JSONL ausente (${label}): ${absPath}`);
  }

  // First pass: exact byte SHA-256 + byteSize (handles LF/CRLF faithfully).
  const { sha256, byteSize } = await computeFileSha256(absPath);
  if (!/^[a-f0-9]{64}$/i.test(expectedSha256)) {
    throw new Error(`SHA-256 esperado inválido no manifest para ${label}: ${expectedSha256}`);
  }
  if (sha256.toLowerCase() !== expectedSha256.toLowerCase()) {
    throw new Error(
      `SHA-256 divergente para ${label}: manifesto=${expectedSha256}, arquivo=${sha256}.`,
    );
  }

  // Second pass: strict line-by-line JSON parsing.
  let lineCount = 0;
  const stream = createReadStream(absPath, { encoding: "utf8" });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    let rawLineNumber = 0;
    for await (const line of rl) {
      rawLineNumber += 1;
      if (line.length === 0) continue;
      if (!line.trim()) {
        throw new Error(`Linha em branco com espaços inválidos em ${label} (linha ${rawLineNumber}).`);
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch (err) {
        throw new Error(
          `JSON inválido em ${label} (linha ${rawLineNumber}): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error(`Registro JSONL não é um objeto em ${label} (linha ${rawLineNumber}).`);
      }
      lineCount += 1;
      await onRecord(parsed as T, rawLineNumber);
    }
  } finally {
    rl.close();
    stream.destroy();
  }

  return { lineCount, byteSize, sha256 };
}

/**
 * Helper puro para criar um arquivo ZIP Stored (sem compressão) em testes
 * locais sem dependências externas.
 */
export function buildTestZipBuffer(files: Array<{ name: string; content: string | Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const file of files) {
    const nameBuf = Buffer.from(file.name, "utf8");
    const dataBuf = typeof file.content === "string" ? Buffer.from(file.content, "utf8") : file.content;
    const crc = computeCrc32(dataBuf);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(LOCAL_HEADER_SIGNATURE, 0);
    localHeader.writeUInt16LE(20, 4); // version needed
    localHeader.writeUInt16LE(0, 6); // flags
    localHeader.writeUInt16LE(0, 8); // stored
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(dataBuf.length, 18);
    localHeader.writeUInt32LE(dataBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, dataBuf);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(CD_SIGNATURE, 0);
    centralHeader.writeUInt16LE(0x0314, 4); // unix + v2.0
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(dataBuf.length, 20);
    centralHeader.writeUInt32LE(dataBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + dataBuf.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIGNATURE, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}
