const DB_NAME = "hikari-admin-import";
const STORE_NAME = "source-archives";
const RECORD_KEY = "latest";
const DB_VERSION = 1;

export interface SavedArtifactZip {
  blob: Blob;
  fileName: string;
  fileSizeBytes: number;
  savedAt: string;
}

function openSourceDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Não foi possível abrir o armazenamento local."));
    request.onblocked = () => reject(new Error("Armazenamento local bloqueado por outra aba."));
  });
}

/** Stores the original ZIP outside JS memory so the same generation can be resumed after closing the browser. */
export async function saveArtifactZipForResume(file: File): Promise<void> {
  if (typeof indexedDB === "undefined") {
    throw new Error("Este navegador não oferece IndexedDB para preservar o ZIP.");
  }

  // Ask the browser to protect this origin's stored data from automatic eviction.
  try {
    if (navigator.storage?.persist) await navigator.storage.persist();
  } catch {
    // Persistence permission is best-effort; IndexedDB may still be available.
  }

  const db = await openSourceDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).put(
        {
          blob: file,
          fileName: file.name,
          fileSizeBytes: file.size,
          savedAt: new Date().toISOString(),
        } satisfies SavedArtifactZip,
        RECORD_KEY,
      );
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("Falha ao salvar o ZIP no armazenamento local."));
      tx.onabort = () => reject(tx.error ?? new Error("Salvamento do ZIP cancelado."));
    });
  } finally {
    db.close();
  }
}

export async function loadArtifactZipForResume(): Promise<SavedArtifactZip | null> {
  if (typeof indexedDB === "undefined") return null;
  const db = await openSourceDb();
  try {
    return await new Promise<SavedArtifactZip | null>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const request = tx.objectStore(STORE_NAME).get(RECORD_KEY);
      request.onsuccess = () => resolve((request.result as SavedArtifactZip | undefined) ?? null);
      request.onerror = () => reject(request.error ?? new Error("Falha ao recuperar o ZIP salvo."));
    });
  } finally {
    db.close();
  }
}

export async function clearArtifactZipForResume(): Promise<void> {
  if (typeof indexedDB === "undefined") return;
  const db = await openSourceDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).delete(RECORD_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("Falha ao remover o ZIP salvo."));
      tx.onabort = () => reject(tx.error ?? new Error("Remoção do ZIP cancelada."));
    });
  } finally {
    db.close();
  }
}


const CATALOG_RECORD_KEY = "catalog-only";

export async function saveCatalogSqliteForResume(file: File): Promise<void> {
  if (typeof indexedDB === "undefined") {
    throw new Error("Este navegador não oferece IndexedDB para preservar o SQLite do catálogo.");
  }
  try {
    if (navigator.storage?.persist) await navigator.storage.persist();
  } catch {
    // Best effort; IndexedDB remains the durable local source when available.
  }
  const db = await openSourceDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).put(
        {
          blob: file,
          fileName: file.name,
          fileSizeBytes: file.size,
          savedAt: new Date().toISOString(),
        } satisfies SavedArtifactZip,
        CATALOG_RECORD_KEY,
      );
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("Falha ao preservar o SQLite do catálogo."));
      tx.onabort = () => reject(tx.error ?? new Error("Salvamento do SQLite do catálogo cancelado."));
    });
  } finally {
    db.close();
  }
}

export async function loadCatalogSqliteForResume(): Promise<SavedArtifactZip | null> {
  if (typeof indexedDB === "undefined") return null;
  const db = await openSourceDb();
  try {
    return await new Promise<SavedArtifactZip | null>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const request = tx.objectStore(STORE_NAME).get(CATALOG_RECORD_KEY);
      request.onsuccess = () => resolve((request.result as SavedArtifactZip | undefined) ?? null);
      request.onerror = () => reject(request.error ?? new Error("Falha ao recuperar o SQLite do catálogo."));
    });
  } finally {
    db.close();
  }
}
