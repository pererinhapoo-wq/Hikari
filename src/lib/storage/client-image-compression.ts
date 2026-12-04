/**
 * HIKARI — Compressão e validação client-side segura de imagens de perfil.
 * Módulo 100% browser-safe (sem dependências de servidor ou `@/lib/db`).
 */

export type ProfileImageKind = "avatar" | "banner";

const MAX_INPUT_BYTES = 5 * 1024 * 1024; // 5 MB
const MAX_GIF_BYTES = 2.5 * 1024 * 1024; // 2.5 MB
const SERVER_LIMIT_BYTES: Record<ProfileImageKind, number> = {
  avatar: 3 * 1024 * 1024, // profile-avatars = 3 MB
  banner: 5 * 1024 * 1024, // profile-banners = 5 MB
};

const VALID_MIME_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
]);

export interface DecodedImageSurface {
  width: number;
  height: number;
  source: CanvasImageSource;
  cleanup: () => void;
}

export interface CompressionCanvas {
  width: number;
  height: number;
  getContext: (contextId: "2d") => {
    clearRect: (x: number, y: number, w: number, h: number) => void;
    drawImage: (
      image: CanvasImageSource,
      dx: number,
      dy: number,
      dw: number,
      dh: number,
    ) => void;
  } | null;
  toBlob: (callback: (blob: Blob | null) => void, type?: string, quality?: number) => void;
}

export interface CompressionDependencies {
  decodeImage?: (file: Blob) => Promise<DecodedImageSurface>;
  createCanvas?: () => CompressionCanvas;
}

export interface ProcessedProfileImageResult {
  file: File | Blob;
  filename: string;
  mimeType: string;
  compressed: boolean;
  fallbackUsed: boolean;
  isGif: boolean;
  originalSize: number;
  finalSize: number;
  width?: number;
  height?: number;
}

export function detectClientImageMimeFromBytes(buffer: Uint8Array): string | null {
  if (buffer.length < 12) return null;

  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "image/jpeg";
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return "image/png";
  }

  // GIF: GIF87a ou GIF89a
  if (
    buffer[0] === 0x47 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x38 &&
    (buffer[4] === 0x37 || buffer[4] === 0x39) &&
    buffer[5] === 0x61
  ) {
    return "image/gif";
  }

  // WebP: RIFF .... WEBP
  if (
    buffer[0] === 0x52 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x46 &&
    buffer[8] === 0x57 &&
    buffer[9] === 0x45 &&
    buffer[10] === 0x42 &&
    buffer[11] === 0x50
  ) {
    return "image/webp";
  }

  return null;
}

export function calculateTargetDimensions(
  srcWidth: number,
  srcHeight: number,
  type: ProfileImageKind,
): { targetWidth: number; targetHeight: number } {
  const w = Math.max(1, Math.round(srcWidth));
  const h = Math.max(1, Math.round(srcHeight));

  if (type === "avatar") {
    const maxDim = 320;
    const aspect = w / h;
    if (aspect > 1) {
      const targetWidth = Math.min(w, maxDim);
      const targetHeight = Math.max(1, Math.round(targetWidth / aspect));
      return { targetWidth, targetHeight };
    }
    const targetHeight = Math.min(h, maxDim);
    const targetWidth = Math.max(1, Math.round(targetHeight * aspect));
    return { targetWidth, targetHeight };
  }

  const maxWidth = 1200;
  if (w > maxWidth) {
    return {
      targetWidth: maxWidth,
      targetHeight: Math.max(1, Math.round((h * maxWidth) / w)),
    };
  }
  return { targetWidth: w, targetHeight: h };
}

async function defaultDecodeImage(file: Blob): Promise<DecodedImageSurface> {
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(file);
      return {
        width: bitmap.width,
        height: bitmap.height,
        source: bitmap,
        cleanup: () => {
          try {
            bitmap.close();
          } catch {
            // ignore
          }
        },
      };
    } catch {
      // Fallback via HTMLImageElement + ObjectURL
    }
  }

  if (typeof Image === "undefined" || typeof URL === "undefined") {
    throw new Error("Ambiente sem decodificador gráfico disponível.");
  }

  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () =>
        reject(new Error("O arquivo de imagem selecionado está corrompido ou é inválido."));
      el.src = objectUrl;
    });

    const width = img.naturalWidth || img.width;
    const height = img.naturalHeight || img.height;
    return {
      width,
      height,
      source: img,
      cleanup: () => {
        URL.revokeObjectURL(objectUrl);
      },
    };
  } catch (err) {
    URL.revokeObjectURL(objectUrl);
    throw err;
  }
}

function defaultCreateCanvas(): CompressionCanvas {
  if (typeof document === "undefined") {
    throw new Error("Document indisponível para processamento via Canvas.");
  }
  return document.createElement("canvas");
}

function replaceExtensionWithWebp(originalName: string): string {
  const base = originalName.replace(/\.[^/.]+$/, "").trim() || "profile-image";
  return `${base}.webp`;
}

/**
 * Valida magic bytes/tamanho e comprime imagens estáticas no navegador para WebP
 * mantendo transparência, proporção e preservando GIFs animados sem achatamento.
 * Em falhas de decodificação/canvas, faz fallback seguro para o arquivo original se
 * estiver íntegro e dentro do limite do servidor.
 */
export async function processProfileImageFile(
  file: File | Blob,
  type: ProfileImageKind,
  deps: CompressionDependencies = {},
): Promise<ProcessedProfileImageResult> {
  const originalName = file instanceof File && file.name ? file.name : `${type}.webp`;
  const declaredType = (file.type || "").toLowerCase();

  if (file.size === 0) {
    throw new Error("O arquivo selecionado está vazio.");
  }

  if (file.size > MAX_INPUT_BYTES) {
    throw new Error("O arquivo selecionado deve ter no máximo 5 MB.");
  }

  if (declaredType && !VALID_MIME_TYPES.has(declaredType)) {
    throw new Error("Formato não suportado. Utilize PNG, JPG, WebP ou GIF.");
  }

  const headerBuf = new Uint8Array(await file.slice(0, 16).arrayBuffer());
  const detectedMime = detectClientImageMimeFromBytes(headerBuf);
  if (!detectedMime || !VALID_MIME_TYPES.has(detectedMime)) {
    throw new Error(
      "Arquivo inválido ou corrompido. Utilize uma imagem real PNG, JPG, WebP ou GIF.",
    );
  }

  if (detectedMime === "image/gif") {
    if (file.size > MAX_GIF_BYTES) {
      throw new Error("O GIF animado pode ter no máximo 2,5 MB.");
    }
    return {
      file,
      filename: originalName.toLowerCase().endsWith(".gif")
        ? originalName
        : `${originalName}.gif`,
      mimeType: "image/gif",
      compressed: false,
      fallbackUsed: false,
      isGif: true,
      originalSize: file.size,
      finalSize: file.size,
    };
  }

  const decodeImage = deps.decodeImage ?? defaultDecodeImage;
  const createCanvas = deps.createCanvas ?? defaultCreateCanvas;

  let decoded: DecodedImageSurface | null = null;
  let canvas: CompressionCanvas | null = null;

  try {
    decoded = await decodeImage(file);
    if (!decoded || decoded.width <= 0 || decoded.height <= 0) {
      throw new Error("Dimensões inválidas na imagem.");
    }

    const { targetWidth, targetHeight } = calculateTargetDimensions(
      decoded.width,
      decoded.height,
      type,
    );

    canvas = createCanvas();
    canvas.width = targetWidth;
    canvas.height = targetHeight;

    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new Error("Contexto 2D do Canvas indisponível.");
    }

    ctx.clearRect(0, 0, targetWidth, targetHeight);
    ctx.drawImage(decoded.source, 0, 0, targetWidth, targetHeight);

    const webpBlob = await new Promise<Blob | null>((resolve) => {
      canvas?.toBlob((b) => resolve(b), "image/webp", 0.88);
    });

    if (!webpBlob || webpBlob.size === 0 || (webpBlob.type && webpBlob.type !== "image/webp")) {
      throw new Error("Navegador não produziu saída WebP válida.");
    }

    const alreadyCompactWebp =
      detectedMime === "image/webp" &&
      decoded.width <= targetWidth &&
      decoded.height <= targetHeight &&
      webpBlob.size >= file.size &&
      file.size <= SERVER_LIMIT_BYTES[type];

    if (alreadyCompactWebp) {
      return {
        file,
        filename: originalName,
        mimeType: "image/webp",
        compressed: false,
        fallbackUsed: false,
        isGif: false,
        originalSize: file.size,
        finalSize: file.size,
        width: decoded.width,
        height: decoded.height,
      };
    }

    if (webpBlob.size > SERVER_LIMIT_BYTES[type]) {
      const limitMb = (SERVER_LIMIT_BYTES[type] / (1024 * 1024)).toFixed(0);
      throw new Error(`A imagem otimizada ainda excede o limite de ${limitMb} MB.`);
    }

    const outName = replaceExtensionWithWebp(originalName);
    const outFile =
      typeof File !== "undefined"
        ? new File([webpBlob], outName, { type: "image/webp" })
        : webpBlob;

    return {
      file: outFile,
      filename: outName,
      mimeType: "image/webp",
      compressed: true,
      fallbackUsed: false,
      isGif: false,
      originalSize: file.size,
      finalSize: webpBlob.size,
      width: targetWidth,
      height: targetHeight,
    };
  } catch (err) {
    if (file.size <= SERVER_LIMIT_BYTES[type]) {
      return {
        file,
        filename: originalName,
        mimeType: detectedMime,
        compressed: false,
        fallbackUsed: true,
        isGif: false,
        originalSize: file.size,
        finalSize: file.size,
      };
    }

    throw err instanceof Error
      ? err
      : new Error("Não foi possível processar a imagem selecionada.");
  } finally {
    try {
      decoded?.cleanup();
    } catch {
      // ignore
    }
    if (canvas) {
      try {
        canvas.width = 0;
        canvas.height = 0;
      } catch {
        // ignore
      }
    }
  }
}
