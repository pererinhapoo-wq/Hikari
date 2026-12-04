#!/usr/bin/env node

/**
 * HIKARI — Suíte de Testes da Etapa 2 (Armazenamento, Compressão e Limpeza Segura)
 *
 * TODOS os testes utilizam mocks isolados em memória:
 * - ZERO objetos reais excluídos no Vercel Blob
 * - ZERO mutações/exclusões em bancos reais
 */

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";

import {
  auditVercelBlobOrphans,
  collectCommentTreeImageUrls,
  deleteCommentTreeAndCleanupBlobs,
  deleteUnreferencedBlobsSafely,
  doesBlobBelongToActor,
  extractManagedBlobPathname,
  findActiveImageReferences,
  isManagedVercelBlobUrl,
} from "../src/lib/storage/blob-cleanup.server.ts";
import {
  calculateTargetDimensions,
  processProfileImageFile,
} from "../src/lib/storage/client-image-compression.ts";
import { isManagedVercelBlobUrlClient } from "../src/lib/storage/image-storage-client.ts";
import { handlePostCleanupAbandoned } from "../src/routes/api/storage/cleanup-abandoned.ts";
import { handleGetAdminBlobAudit } from "../src/routes/api/admin/blob-audit.ts";
import { handlePostCommentsEdit } from "../src/routes/api/comments.edit.ts";
import { handlePostAdminComments } from "../src/routes/api/admin/comments.ts";
import { handlePostAdminCommentReports } from "../src/routes/api/admin/comment-reports.ts";
import { collectReplacedCatalogMediaUrls } from "../src/lib/catalog-admin-ops.server.ts";
import {
  cleanupReplacedEpisodeThumbnail,
  handleDeleteCatalogEpisode,
} from "../src/routes/api/admin/catalog-episode.ts";
import { handleDeleteCatalogSeason } from "../src/routes/api/admin/catalog-season.ts";

console.log("=== HIKARI — Suíte de Validação da Etapa 2 (18 Testes Isolados) ===\n");

const BLOB_BASE = "https://abc123.public.blob.vercel-storage.com";

function makePngBytes(size = 64) {
  const buf = new Uint8Array(Math.max(16, size));
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  return buf;
}

function makeGifBytes(size = 64) {
  const buf = new Uint8Array(Math.max(16, size));
  buf.set([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00], 0);
  return buf;
}

function createFakeCanvas({ webpSize = 2048, shouldFail = false } = {}) {
  const canvas = {
    width: 0,
    height: 0,
    getContext() {
      if (shouldFail) return null;
      return {
        clearRect() {},
        drawImage() {},
      };
    },
    toBlob(cb, type) {
      if (shouldFail) {
        cb(null);
        return;
      }
      cb(new Blob([new Uint8Array(webpSize)], { type: type || "image/webp" }));
    },
  };
  return canvas;
}

// -------------------------------------------------------------
// Teste 1: Validação estrita de URL gerenciada e anti path-traversal
// -------------------------------------------------------------
console.log("1. Testando validação estrita de URL do Vercel Blob...");
const validAvatarUrl = `${BLOB_BASE}/hikari/avatars/user123-1700000000-pic.webp`;
assert.equal(isManagedVercelBlobUrl(validAvatarUrl), true);
assert.equal(isManagedVercelBlobUrlClient(validAvatarUrl), true);
assert.equal(
  extractManagedBlobPathname(validAvatarUrl),
  "hikari/avatars/user123-1700000000-pic.webp",
);
assert.equal(isManagedVercelBlobUrl("https://cdn.myanimelist.net/images/1.jpg"), false);
assert.equal(isManagedVercelBlobUrl("/assets/badges/admin.webp"), false);
assert.equal(isManagedVercelBlobUrl("blob:https://hikari.app/123"), false);
assert.equal(isManagedVercelBlobUrl("data:image/png;base64,AAA"), false);
assert.equal(
  isManagedVercelBlobUrl(`${BLOB_BASE}/hikari/avatars/../../etc/passwd`),
  false,
);
assert.equal(
  isManagedVercelBlobUrl(`${BLOB_BASE}/other-app/avatars/file.webp`),
  false,
);
console.log("✓ Teste 1 aprovado.\n");

// -------------------------------------------------------------
// Teste 2: Autorização por ator (doesBlobBelongToActor)
// -------------------------------------------------------------
console.log("2. Testando verificação de propriedade por ator (doesBlobBelongToActor)...");
const ownAvatar = `${BLOB_BASE}/hikari/avatars/usrabc-1700-a.webp`;
const otherAvatar = `${BLOB_BASE}/hikari/avatars/usrother-1700-a.webp`;
const adminCover = `${BLOB_BASE}/hikari/covers/adm1-1700-c.webp`;

assert.equal(doesBlobBelongToActor(ownAvatar, "usr_abc", false), true);
assert.equal(doesBlobBelongToActor(otherAvatar, "usr_abc", false), false);
assert.equal(doesBlobBelongToActor(adminCover, "usr_abc", false), false);
assert.equal(doesBlobBelongToActor(adminCover, "usr_abc", true), true);
console.log("✓ Teste 2 aprovado.\n");

// -------------------------------------------------------------
// Teste 3: Comportamento fail-closed se consulta ao DB falhar
// -------------------------------------------------------------
console.log("3. Testando abortamento fail-closed quando o banco falha...");
let delCalledOnDbFail = false;
const failingSql = {
  async query() {
    throw new Error("DB connection lost");
  },
};
const failClosedRes = await deleteUnreferencedBlobsSafely([validAvatarUrl], {
  sql: failingSql,
  token: "mock-token",
  del: async () => {
    delCalledOnDbFail = true;
  },
});
assert.equal(failClosedRes.ok, false);
assert.equal(failClosedRes.aborted, true);
assert.equal(delCalledOnDbFail, false);
assert.equal(failClosedRes.deleted.length, 0);
console.log("✓ Teste 3 aprovado.\n");

// -------------------------------------------------------------
// Teste 4: Proteção contra exclusão de URL ainda referenciada
// -------------------------------------------------------------
console.log("4. Testando proteção de URLs ainda referenciadas no banco...");
const orphanThumb = `${BLOB_BASE}/hikari/thumbnails/adm1-1700-orphan.webp`;
const sharedThumb = `${BLOB_BASE}/hikari/thumbnails/adm1-1700-shared.webp`;
const deletedMockUrls = [];
const mockRefSql = {
  async query() {
    return [{ ref_url: sharedThumb }];
  },
};
const refGuardRes = await deleteUnreferencedBlobsSafely([orphanThumb, sharedThumb], {
  sql: mockRefSql,
  token: "mock-token",
  del: async (target) => {
    deletedMockUrls.push(String(target));
  },
});
assert.equal(refGuardRes.ok, true);
assert.equal(refGuardRes.aborted, false);
assert.deepEqual(refGuardRes.deleted, [orphanThumb]);
assert.deepEqual(refGuardRes.skippedReferenced, [sharedThumb]);
assert.deepEqual(deletedMockUrls, [orphanThumb]);
console.log("✓ Teste 4 aprovado.\n");

// -------------------------------------------------------------
// Teste 5: Fail-open sem token ou quando del() lança erro
// -------------------------------------------------------------
console.log("5. Testando comportamento fail-open sem token ou em falha do del()...");
const prevEnvToken = process.env.BLOB_READ_WRITE_TOKEN;
delete process.env.BLOB_READ_WRITE_TOKEN;
try {
  const noTokenRes = await deleteUnreferencedBlobsSafely([orphanThumb], {
    sql: { async query() { return []; } },
  });
  assert.equal(noTokenRes.ok, true);
  assert.equal(noTokenRes.aborted, false);
  assert.deepEqual(noTokenRes.skippedNoToken, [orphanThumb]);
} finally {
  if (prevEnvToken) process.env.BLOB_READ_WRITE_TOKEN = prevEnvToken;
}

const delErrorRes = await deleteUnreferencedBlobsSafely([orphanThumb], {
  sql: { async query() { return []; } },
  token: "mock-token",
  del: async () => {
    throw new Error("Blob network timeout");
  },
});
assert.equal(delErrorRes.ok, false);
assert.equal(delErrorRes.aborted, false);
assert.equal(delErrorRes.failed.length, 1);
assert.equal(delErrorRes.failed[0].pathname, "hikari/thumbnails/adm1-1700-orphan.webp");
console.log("✓ Teste 5 aprovado.\n");

// -------------------------------------------------------------
// Teste 6: Endpoint /api/storage/cleanup-abandoned (401, 403, 200)
// -------------------------------------------------------------
console.log("6. Testando /api/storage/cleanup-abandoned...");
const unauthReq = new Request("https://hikari.app/api/storage/cleanup-abandoned", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ urls: [ownAvatar] }),
});
const unauthRes = await handlePostCleanupAbandoned(unauthReq, {
  assertSameSite: () => {},
  getSql: async () => ({ async query() { return []; } }),
  resolveUser: async () => null,
});
assert.equal(unauthRes.status, 401);

const crossUserReq = new Request("https://hikari.app/api/storage/cleanup-abandoned", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ urls: [otherAvatar] }),
});
const crossUserRes = await handlePostCleanupAbandoned(crossUserReq, {
  assertSameSite: () => {},
  getSql: async () => ({ async query() { return []; } }),
  resolveUser: async () => ({ id: "usr_abc", email: "u@hikari.app", name: "User" }),
  isAdmin: async () => false,
});
assert.equal(crossUserRes.status, 403);

let cleanupEndpointCalledWith = null;
const ownReq = new Request("https://hikari.app/api/storage/cleanup-abandoned", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ urls: [ownAvatar, "https://external.site/a.jpg"] }),
});
const ownRes = await handlePostCleanupAbandoned(ownReq, {
  assertSameSite: () => {},
  getSql: async () => ({ async query() { return []; } }),
  resolveUser: async () => ({ id: "usr_abc", email: "u@hikari.app", name: "User" }),
  isAdmin: async () => false,
  cleanupBlobs: async (urls) => {
    cleanupEndpointCalledWith = urls;
    return {
      ok: true,
      aborted: false,
      deleted: urls.filter((u) => typeof u === "string"),
      skippedReferenced: [],
      skippedUnmanaged: [],
      skippedNoToken: [],
      failed: [],
    };
  },
});
assert.equal(ownRes.status, 200);
const ownJson = await ownRes.json();
assert.equal(ownJson.deletedCount, 1);
assert.equal(ownJson.skippedUnmanagedCount, 1);
assert.deepEqual(cleanupEndpointCalledWith, [ownAvatar]);
console.log("✓ Teste 6 aprovado.\n");

// -------------------------------------------------------------
// Teste 7: Compressão client-side (avatar e banner + limpeza de recursos)
// -------------------------------------------------------------
console.log("7. Testando compressão client-side para WebP sem upscaling...");
assert.deepEqual(calculateTargetDimensions(1000, 500, "avatar"), {
  targetWidth: 320,
  targetHeight: 160,
});
assert.deepEqual(calculateTargetDimensions(2400, 800, "banner"), {
  targetWidth: 1200,
  targetHeight: 400,
});
assert.deepEqual(calculateTargetDimensions(180, 180, "avatar"), {
  targetWidth: 180,
  targetHeight: 180,
});

let bitmapCleaned = false;
const fakePngFile = new File([makePngBytes(50_000)], "foto.png", { type: "image/png" });
const fakeCanvas = createFakeCanvas({ webpSize: 4096 });
const compressedAvatar = await processProfileImageFile(fakePngFile, "avatar", {
  decodeImage: async () => ({
    width: 1280,
    height: 1280,
    source: {},
    cleanup: () => {
      bitmapCleaned = true;
    },
  }),
  createCanvas: () => fakeCanvas,
});
assert.equal(compressedAvatar.compressed, true);
assert.equal(compressedAvatar.mimeType, "image/webp");
assert.equal(compressedAvatar.filename, "foto.webp");
assert.equal(compressedAvatar.width, 320);
assert.equal(compressedAvatar.height, 320);
assert.equal(bitmapCleaned, true);
assert.equal(fakeCanvas.width, 0, "Canvas deve ser zerado no finally.");
assert.equal(fakeCanvas.height, 0, "Canvas deve ser zerado no finally.");
console.log("✓ Teste 7 aprovado.\n");

// -------------------------------------------------------------
// Teste 8: Preservação de GIF, limites, magic bytes e fallback seguro
// -------------------------------------------------------------
console.log("8. Testando preservação de GIF animado, limites e fallback seguro...");
const smallGif = new File([makeGifBytes(1024)], "anim.gif", { type: "image/gif" });
const gifRes = await processProfileImageFile(smallGif, "avatar");
assert.equal(gifRes.isGif, true);
assert.equal(gifRes.compressed, false);
assert.equal(gifRes.mimeType, "image/gif");

const bigGif = new File([makeGifBytes(2.6 * 1024 * 1024)], "big.gif", { type: "image/gif" });
await assert.rejects(() => processProfileImageFile(bigGif, "avatar"), /2,5 MB/);

const fakeSvgAsPng = new File([new TextEncoder().encode("<svg></svg>    ")], "evil.png", {
  type: "image/png",
});
await assert.rejects(() => processProfileImageFile(fakeSvgAsPng, "avatar"), /inválido/i);

const fallbackRes = await processProfileImageFile(
  new File([makePngBytes(4096)], "fallback.png", { type: "image/png" }),
  "avatar",
  {
    decodeImage: async () => {
      throw new Error("Decoder crash");
    },
  },
);
assert.equal(fallbackRes.fallbackUsed, true);
assert.equal(fallbackRes.compressed, false);
assert.equal(fallbackRes.mimeType, "image/png");
console.log("✓ Teste 8 aprovado.\n");

// -------------------------------------------------------------
// Teste 9: Coleta recursiva e exclusão de árvore de comentários + Blobs
// -------------------------------------------------------------
console.log("9. Testando coleta recursiva e limpeza de Blobs em árvore de comentários...");
const rootImg = `${BLOB_BASE}/hikari/comments/u1-1-root.webp`;
const replyImg = `${BLOB_BASE}/hikari/comments/u2-2-reply.webp`;
const sqlLog = [];
const mockCommentTreeSql = {
  async query(text) {
    sqlLog.push(text);
    if (text.includes("WITH RECURSIVE comment_tree")) {
      return [
        { id: "c-root", imageUrl: rootImg },
        { id: "c-reply-1", imageUrl: replyImg },
        { id: "c-reply-2", imageUrl: null },
      ];
    }
    if (text.includes('DELETE FROM "comment"')) {
      return [{ id: "c-root" }];
    }
    // findActiveImageReferences: nenhuma referência restante após delete
    return [];
  },
};
const collected = await collectCommentTreeImageUrls(mockCommentTreeSql, "c-root");
assert.deepEqual(collected.commentIds, ["c-root", "c-reply-1", "c-reply-2"]);
assert.deepEqual(collected.imageUrls, [rootImg, replyImg]);

const deletedTreeUrls = [];
const treeDeleteRes = await deleteCommentTreeAndCleanupBlobs(mockCommentTreeSql, "c-root", {
  token: "mock-token",
  del: async (u) => {
    deletedTreeUrls.push(String(u));
  },
});
assert.equal(treeDeleteRes.deletedCount, 3);
assert.deepEqual(deletedTreeUrls, [rootImg, replyImg]);
console.log("✓ Teste 9 aprovado.\n");

// -------------------------------------------------------------
// Teste 10: Endpoint /api/comments/edit (edição preservando/trocando imageUrl e exclusão)
// -------------------------------------------------------------
console.log("10. Testando /api/comments/edit (edit com remoção/preservação de imagem e delete)...");
const oldCommentImg = `${BLOB_BASE}/hikari/comments/u1-100-old.webp`;
let editedBlobCleanupUrls = null;
let lastUpdateParams = null;

const editMockSql = {
  async query(text, params) {
    if (text.includes('from "comment"') && text.includes("select")) {
      return [
        {
          id: "cmt-1",
          userId: "u1",
          content: "original",
          imageUrl: oldCommentImg,
          isSpoiler: false,
          parentId: null,
          animeId: "a1",
          episodeId: "ep1",
        },
      ];
    }
    if (text.includes('update "comment"')) {
      lastUpdateParams = params;
      return [
        {
          id: "cmt-1",
          content: params[0],
          isSpoiler: params[1],
          imageUrl: params[2],
          updatedAt: new Date("2026-12-01T00:00:00Z"),
        },
      ];
    }
    return [];
  },
};

// Edição sem alterar imagem preserva imageUrl existente
const keepImgReq = new Request("https://hikari.app/api/comments/edit", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ commentId: "cmt-1", action: "edit", content: "editado" }),
});
const keepImgRes = await handlePostCommentsEdit(keepImgReq, {
  evaluateGate: async () => ({ status: "allow" }),
  getSql: async () => editMockSql,
  resolveUser: async () => ({ id: "u1", email: "u1@hikari.app" }),
  isAdmin: async () => false,
  getActiveBan: async () => null,
  bumpRoom: async () => {},
  deleteBlobs: async (urls) => {
    editedBlobCleanupUrls = urls;
    return { ok: true, aborted: false, deleted: [], skippedReferenced: [], skippedUnmanaged: [], skippedNoToken: [], failed: [] };
  },
});
assert.equal(keepImgRes.status, 200);
assert.equal(lastUpdateParams[2], oldCommentImg);
assert.equal(editedBlobCleanupUrls, null);

// Edição removendo imagem aciona limpeza pós-commit
const removeImgReq = new Request("https://hikari.app/api/comments/edit", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    commentId: "cmt-1",
    action: "edit",
    content: "sem imagem agora",
    removeImage: true,
  }),
});
const removeImgRes = await handlePostCommentsEdit(removeImgReq, {
  evaluateGate: async () => ({ status: "allow" }),
  getSql: async () => editMockSql,
  resolveUser: async () => ({ id: "u1", email: "u1@hikari.app" }),
  isAdmin: async () => false,
  getActiveBan: async () => null,
  bumpRoom: async () => {},
  deleteBlobs: async (urls) => {
    editedBlobCleanupUrls = urls;
    return { ok: true, aborted: false, deleted: urls, skippedReferenced: [], skippedUnmanaged: [], skippedNoToken: [], failed: [] };
  },
});
assert.equal(removeImgRes.status, 200);
assert.deepEqual(editedBlobCleanupUrls, [oldCommentImg]);

// Delete via comments/edit usa exclusão recursiva
let editDeleteTreeCalled = false;
const delCommentReq = new Request("https://hikari.app/api/comments/edit", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ commentId: "cmt-1", action: "delete" }),
});
const delCommentRes = await handlePostCommentsEdit(delCommentReq, {
  evaluateGate: async () => ({ status: "allow" }),
  getSql: async () => editMockSql,
  resolveUser: async () => ({ id: "u1", email: "u1@hikari.app" }),
  isAdmin: async () => false,
  getActiveBan: async () => null,
  bumpRoom: async () => {},
  deleteCommentTree: async (_sql, id) => {
    editDeleteTreeCalled = id === "cmt-1";
    return { deletedCount: 1, commentIds: ["cmt-1"], imageUrls: [], cleanup: {} };
  },
});
assert.equal(delCommentRes.status, 200);
assert.equal(editDeleteTreeCalled, true);
console.log("✓ Teste 10 aprovado.\n");

// -------------------------------------------------------------
// Teste 11: Moderação admin (/api/admin/comments e /api/admin/comment-reports)
// -------------------------------------------------------------
console.log("11. Testando exclusão de comentários e denúncias no Admin com limpeza recursiva...");
let adminCommentsTreeDeleted = false;
const adminCommentsRes = await handlePostAdminComments(
  new Request("https://hikari.app/api/admin/comments", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ commentId: "cmt-admin-1", action: "delete" }),
  }),
  {
    assertSameSite: () => {},
    verifyAdmin: async () => ({ id: "adm-1", email: "adm@hikari.app" }),
    getSql: async () => ({
      async query() {
        return [{ id: "cmt-admin-1", isSpoiler: false }];
      },
    }),
    deleteCommentTree: async (_sql, id) => {
      adminCommentsTreeDeleted = id === "cmt-admin-1";
      return { deletedCount: 2 };
    },
  },
);
assert.equal(adminCommentsRes.status, 200);
assert.equal(adminCommentsTreeDeleted, true);

let adminReportsTreeDeleted = false;
const adminReportsRes = await handlePostAdminCommentReports(
  new Request("https://hikari.app/api/admin/comment-reports", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ commentId: "cmt-report-1", action: "delete" }),
  }),
  {
    assertSameSite: () => {},
    verifyAdmin: async () => ({ id: "adm-1", email: "adm@hikari.app" }),
    getSql: async () => ({
      async query() {
        return [{ id: "cmt-report-1" }];
      },
    }),
    deleteCommentTree: async (_sql, id) => {
      adminReportsTreeDeleted = id === "cmt-report-1";
      return { deletedCount: 1 };
    },
  },
);
assert.equal(adminReportsRes.status, 200);
assert.equal(adminReportsTreeDeleted, true);
console.log("✓ Teste 11 aprovado.\n");

// -------------------------------------------------------------
// Teste 12: Substituição de capa/banner do catálogo e thumbnail de episódio
// -------------------------------------------------------------
console.log("12. Testando coleta e limpeza de capa/banner/miniatura substituídos...");
const oldCover = `${BLOB_BASE}/hikari/covers/adm1-old-cover.webp`;
const newCover = `${BLOB_BASE}/hikari/covers/adm1-new-cover.webp`;
const sameBanner = `${BLOB_BASE}/hikari/banners/adm1-same-banner.webp`;

assert.deepEqual(
  collectReplacedCatalogMediaUrls(
    { cover: oldCover, banner: sameBanner },
    { cover: newCover, banner: sameBanner },
  ),
  [oldCover],
);
assert.deepEqual(
  collectReplacedCatalogMediaUrls(
    { cover: oldCover, banner: sameBanner },
    { cover: null, banner: "" },
  ),
  [oldCover, sameBanner],
);

let replacedThumbCleaned = null;
const oldEpThumb = `${BLOB_BASE}/hikari/thumbnails/adm1-old-ep.webp`;
const newEpThumb = `${BLOB_BASE}/hikari/thumbnails/adm1-new-ep.webp`;
await cleanupReplacedEpisodeThumbnail(
  { async query() { return []; } },
  oldEpThumb,
  newEpThumb,
  {
    cleanupBlobs: async (urls) => {
      replacedThumbCleaned = urls;
      return { ok: true, aborted: false, deleted: urls, skippedReferenced: [], skippedUnmanaged: [], skippedNoToken: [], failed: [] };
    },
  },
);
assert.deepEqual(replacedThumbCleaned, [oldEpThumb]);
console.log("✓ Teste 12 aprovado.\n");

// -------------------------------------------------------------
// Teste 13: DELETE /api/admin/catalog-episode limpa miniatura pós-commit
// -------------------------------------------------------------
console.log("13. Testando DELETE /api/admin/catalog-episode com limpeza pós-commit...");
let deletedEpisodeThumbUrls = null;
const mockEpDelSql = Object.assign(
  async () => [],
  {
    query: async () => [],
  },
);
const epDelRes = await handleDeleteCatalogEpisode(
  {
    request: new Request("https://hikari.app/api/admin/catalog-episode?id=ep-del-1", {
      method: "DELETE",
    }),
  },
  {
    assertSameSite: () => {},
    requireAdmin: async () => "adm-1",
    getSql: async () => mockEpDelSql,
    withTransaction: async (cb) => {
      const txMock = Object.assign(
        async () => [],
        {
          query: async (text) => {
            if (text.includes('DELETE FROM "catalog_episode"')) {
              return [
                {
                  id: "ep-del-1",
                  animeId: "local-1",
                  seasonNumber: 1,
                  number: 1,
                  thumbnail: oldEpThumb,
                },
              ];
            }
            if (text.includes('SELECT "episode_history"')) {
              return [{ episode_history: [] }];
            }
            return [];
          },
        },
      );
      return cb(txMock);
    },
    deleteSources: async () => {},
    cleanupBlobs: async (urls) => {
      deletedEpisodeThumbUrls = urls;
      return {
        ok: true,
        aborted: false,
        deleted: urls,
        skippedReferenced: [],
        skippedUnmanaged: [],
        skippedNoToken: [],
        failed: [],
      };
    },
  },
);
assert.equal(epDelRes.status, 200);
assert.deepEqual(deletedEpisodeThumbUrls, [oldEpThumb]);
console.log("✓ Teste 13 aprovado.\n");

// -------------------------------------------------------------
// Teste 14: DELETE /api/admin/catalog-season limpa miniaturas dos episódios da temporada
// -------------------------------------------------------------
console.log("14. Testando DELETE /api/admin/catalog-season com limpeza de miniaturas...");
const sEp1Thumb = `${BLOB_BASE}/hikari/thumbnails/adm1-s1e1.webp`;
const sEp2Thumb = `${BLOB_BASE}/hikari/thumbnails/adm1-s1e2.webp`;
let seasonCleanupUrls = null;
const mockSeasonSql = Object.assign(
  async () => [],
  {
    query: async () => [],
  },
);
const seasonDelRes = await handleDeleteCatalogSeason(
  {
    request: new Request(
      "https://hikari.app/api/admin/catalog-season?animeId=anime-1&seasonNumber=2",
      { method: "DELETE" },
    ),
  },
  {
    assertSameSite: () => {},
    requireAdmin: async () => "adm-1",
    getSql: async () => mockSeasonSql,
    withTransaction: async (cb) => {
      const txMock = {
        async query(text) {
          if (text.includes('SELECT "id", "seasonNumber", "number"')) {
            return [
              { id: "s2-ep1", seasonNumber: 2, number: 1 },
              { id: "s2-ep2", seasonNumber: 2, number: 2 },
            ];
          }
          if (text.includes('SELECT "episode_history"')) {
            return [{ episode_history: [] }];
          }
          if (text.includes('DELETE FROM "catalog_season"')) {
            return [{ number: 2 }];
          }
          if (text.includes('DELETE FROM "catalog_episode"')) {
            return [
              { id: "s2-ep1", thumbnail: sEp1Thumb },
              { id: "s2-ep2", thumbnail: sEp2Thumb },
            ];
          }
          return [];
        },
      };
      return cb(txMock);
    },
    cleanupBlobs: async (urls) => {
      seasonCleanupUrls = urls;
      return {
        ok: true,
        aborted: false,
        deleted: urls,
        skippedReferenced: [],
        skippedUnmanaged: [],
        skippedNoToken: [],
        failed: [],
      };
    },
  },
);
assert.equal(seasonDelRes.status, 200);
assert.deepEqual(seasonCleanupUrls, [sEp1Thumb, sEp2Thumb]);
console.log("✓ Teste 14 aprovado.\n");

// -------------------------------------------------------------
// Teste 15: Arquivamento lógico do anime preserva mídias no Vercel Blob
// -------------------------------------------------------------
console.log("15. Testando preservação de Blobs no arquivamento lógico do catálogo...");
const catalogAdminSrc = await fs.readFile(
  path.resolve("src/lib/catalog-admin-ops.server.ts"),
  "utf8",
);
const archiveFnStart = catalogAdminSrc.indexOf("export async function executeAdminArchiveCatalogAnime");
assert.ok(archiveFnStart > 0);
const archiveFnBody = catalogAdminSrc.slice(archiveFnStart);
assert.equal(
  archiveFnBody.includes("deleteUnreferencedBlobsSafely"),
  false,
  "executeAdminArchiveCatalogAnime nunca deve apagar Blobs durante arquivamento lógico.",
);
assert.equal(
  archiveFnBody.includes("vercelBlobDel"),
  false,
  "executeAdminArchiveCatalogAnime nunca deve chamar del() do Vercel Blob.",
);
console.log("✓ Teste 15 aprovado.\n");

// -------------------------------------------------------------
// Teste 16: Auditoria somente leitura sem BLOB_READ_WRITE_TOKEN (honestidade / 503)
// -------------------------------------------------------------
console.log("16. Testando auditoria somente leitura sem BLOB_READ_WRITE_TOKEN...");
const prevAuditToken = process.env.BLOB_READ_WRITE_TOKEN;
delete process.env.BLOB_READ_WRITE_TOKEN;
try {
  const noTokAudit = await auditVercelBlobOrphans();
  assert.equal(noTokAudit.configured, false);
  assert.equal(noTokAudit.ok, false);
  assert.equal(noTokAudit.deletionExecuted, false);
  assert.equal(noTokAudit.totalListedBlobs, 0);

  const apiAuditRes = await handleGetAdminBlobAudit(
    new Request("https://hikari.app/api/admin/blob-audit", { method: "GET" }),
    {
      assertSameSite: () => {},
      verifyAdmin: async () => ({ id: "adm-1", email: "adm@hikari.app" }),
    },
  );
  assert.equal(apiAuditRes.status, 503);
  const apiAuditJson = await apiAuditRes.json();
  assert.equal(apiAuditJson.configured, false);
  assert.equal(apiAuditJson.deletionExecuted, false);
} finally {
  if (prevAuditToken) process.env.BLOB_READ_WRITE_TOKEN = prevAuditToken;
}
console.log("✓ Teste 16 aprovado.\n");

// -------------------------------------------------------------
// Teste 17: Auditoria somente leitura classificando ATIVO, POSSÍVEL ÓRFÃO, ÓRFÃO COMPROVADO e INCONCLUSIVO
// -------------------------------------------------------------
console.log("17. Testando classificação da auditoria somente leitura (sem del)...");
const activeUrl = `${BLOB_BASE}/hikari/covers/adm1-active.webp`;
const snapshotUrl = `${BLOB_BASE}/hikari/covers/adm1-snapshot.webp`;
const provedOrphanUrl = `${BLOB_BASE}/hikari/avatars/u9-orphan.webp`;
const unknownFolderUrl = `${BLOB_BASE}/custom/unknown.webp`;

const auditReport = await auditVercelBlobOrphans({
  token: "mock-read-token",
  list: async () => ({
    hasMore: false,
    blobs: [
      { url: activeUrl, pathname: "hikari/covers/adm1-active.webp", size: 1000, uploadedAt: "2026-10-01T00:00:00Z" },
      { url: snapshotUrl, pathname: "hikari/covers/adm1-snapshot.webp", size: 2000, uploadedAt: "2026-10-02T00:00:00Z" },
      { url: provedOrphanUrl, pathname: "hikari/avatars/u9-orphan.webp", size: 3000, uploadedAt: "2026-10-03T00:00:00Z" },
      { url: unknownFolderUrl, pathname: "custom/unknown.webp", size: 4000, uploadedAt: "2026-10-04T00:00:00Z" },
    ],
  }),
  sql: {
    async query(text) {
      if (text.includes("catalog_anime.cover")) {
        return [{ source: "catalog_anime.cover", ref_url: activeUrl }];
      }
      if (text.includes("animeSnapshot")) {
        return [{ source: "user_favorite.animeSnapshot.cover", ref_url: snapshotUrl }];
      }
      return [];
    },
  },
});

assert.equal(auditReport.ok, true);
assert.equal(auditReport.configured, true);
assert.equal(auditReport.deletionExecuted, false);
assert.equal(auditReport.totalListedBlobs, 4);
assert.equal(auditReport.totalListedBytes, 10000);
assert.equal(auditReport.countsByClassification["ATIVO"], 1);
assert.equal(auditReport.countsByClassification["POSSÍVEL ÓRFÃO"], 1);
assert.equal(auditReport.countsByClassification["ÓRFÃO COMPROVADO"], 1);
assert.equal(auditReport.countsByClassification["INCONCLUSIVO"], 1);
console.log("✓ Teste 17 aprovado.\n");

// -------------------------------------------------------------
// Teste 18: Contrato de UI/bundle cliente (sem imports .server, sem função morta, presença de cleanup)
// -------------------------------------------------------------
console.log("18. Testando contratos de integração cliente e remoção de código morto...");
const profileModalSrc = await fs.readFile(
  path.resolve("src/components/profile/ProfileEditModal.tsx"),
  "utf8",
);
const commentsSectionSrc = await fs.readFile(
  path.resolve("src/components/comments/EpisodeCommentsSection.tsx"),
  "utf8",
);
const adminEditorSrc = await fs.readFile(
  path.resolve("src/routes/admin.$id.tsx"),
  "utf8",
);
const metadataEditorSrc = await fs.readFile(
  path.resolve("src/components/admin/anime-editor/editor-metadata.tsx"),
  "utf8",
);

assert.equal(profileModalSrc.includes("_processImageFile"), false, "Função morta _processImageFile deve ter sido removida.");
assert.equal(profileModalSrc.includes("processProfileImageFile"), true, "ProfileEditModal deve usar processProfileImageFile.");
assert.equal(profileModalSrc.includes("cleanupAbandonedUploads"), true, "ProfileEditModal deve limpar uploads abandonados.");
assert.equal(commentsSectionSrc.includes("cleanupAbandonedUploads"), true, "EpisodeCommentsSection deve limpar upload se comentário falhar.");
assert.equal(adminEditorSrc.includes("cleanupAbandonedUploads"), true, "Admin editor deve limpar uploads de sessão abandonados.");
assert.equal(metadataEditorSrc.includes("onSessionMediaUpload"), true, "EditorMetadata deve notificar uploads de capa/banner da sessão.");

for (const [label, src] of [
  ["ProfileEditModal.tsx", profileModalSrc],
  ["EpisodeCommentsSection.tsx", commentsSectionSrc],
  ["admin.$id.tsx", adminEditorSrc],
  ["editor-metadata.tsx", metadataEditorSrc],
  ["client-image-compression.ts", await fs.readFile(path.resolve("src/lib/storage/client-image-compression.ts"), "utf8")],
]) {
  assert.equal(
    src.includes("blob-cleanup.server"),
    false,
    `Módulo cliente ${label} não pode importar blob-cleanup.server.`,
  );
}
console.log("✓ Teste 18 aprovado.\n");

console.log("=========================================================================");
console.log("SUCESSO TOTAL: TODOS OS 18 TESTES DA ETAPA 2 FORAM EXECUTADOS E APROVADOS!");
console.log("=========================================================================\n");

process.exit(0);
