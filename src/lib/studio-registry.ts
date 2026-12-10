export type StudioAuthorizationStatus =
  | "authorized"
  | "pending_authorization";

export interface StudioSourceMetadata {
  officialWebsite?: string;
  imageOrigin?: string;
  authorizationStatus: StudioAuthorizationStatus;
  authorizationNotes: string;
}

export interface StudioRegistryEntry {
  anilistId: number;
  canonicalName: string;
  aliases: string[];
  imageKitPath: string;
  /**
   * Somente true quando uma imagem quadrada oficial de perfil da marca
   * foi devidamente verificada quanto aos termos de uso e enviada ao ImageKit
   * no caminho `hikari/studios/{anilistId}.webp`.
   */
  hasOfficialAsset: boolean;
  cacheVersion?: string | number;
  source: StudioSourceMetadata;
}

export const STUDIO_IMAGEKIT_FOLDER = "hikari/studios";

export function getStudioImageKitPath(anilistId: number): string {
  return `${STUDIO_IMAGEKIT_FOLDER}/${anilistId}.webp`;
}

function createPendingEntry(params: {
  anilistId: number;
  canonicalName: string;
  aliases?: string[];
  officialWebsite?: string;
}): StudioRegistryEntry {
  return {
    anilistId: params.anilistId,
    canonicalName: params.canonicalName,
    aliases: params.aliases ?? [],
    imageKitPath: getStudioImageKitPath(params.anilistId),
    hasOfficialAsset: false,
    source: {
      officialWebsite: params.officialWebsite,
      authorizationStatus: "pending_authorization",
      authorizationNotes:
        "Pendente de verificação documental de licença/press-kit e upload no ImageKit.",
    },
  };
}

export const STUDIO_REGISTRY: readonly StudioRegistryEntry[] = [
  createPendingEntry({
    anilistId: 1,
    canonicalName: "Studio Pierrot",
    aliases: ["Pierrot", "Studio Pierrot Co., Ltd.", "株式会社ぴえろ"],
    officialWebsite: "https://pierrot.jp/",
  }),
  createPendingEntry({
    anilistId: 2,
    canonicalName: "Kyoto Animation",
    aliases: ["KyoAni", "Kyoto Animation Co., Ltd.", "京都アニメーション"],
    officialWebsite: "https://www.kyotoanimation.co.jp/",
  }),
  createPendingEntry({
    anilistId: 3,
    canonicalName: "GONZO",
    aliases: ["Gonzo", "GONZO K.K.", "株式会社ゴンゾ"],
    officialWebsite: "https://www.gonzo.co.jp/",
  }),
  createPendingEntry({
    anilistId: 4,
    canonicalName: "bones",
    aliases: ["Bones", "BONES", "Studio Bones", "Bones Inc.", "株式会社ボンズ"],
    officialWebsite: "https://www.bones.co.jp/",
  }),
  createPendingEntry({
    anilistId: 6,
    canonicalName: "GAINAX",
    aliases: ["Gainax", "GAINAX Co., Ltd.", "ガイナックス"],
  }),
  createPendingEntry({
    anilistId: 7,
    canonicalName: "J.C.STAFF",
    aliases: ["J.C. Staff", "JC Staff", "J.C.STAFF Co., Ltd.", "ジェー・シー・スタッフ"],
    officialWebsite: "https://www.jcstaff.co.jp/",
  }),
  createPendingEntry({
    anilistId: 10,
    canonicalName: "Production I.G",
    aliases: ["Production IG", "Production I.G, Inc.", "プロダクション I.G"],
    officialWebsite: "https://www.production-ig.co.jp/",
  }),
  createPendingEntry({
    anilistId: 11,
    canonicalName: "MADHOUSE",
    aliases: ["Madhouse", "Madhouse Inc.", "マッドハウス"],
    officialWebsite: "https://www.madhouse.co.jp/",
  }),
  createPendingEntry({
    anilistId: 14,
    canonicalName: "Sunrise",
    aliases: ["SUNRISE", "Sunrise Inc.", "サンライズ"],
    officialWebsite: "https://www.sunrise-inc.co.jp/",
  }),
  createPendingEntry({
    anilistId: 18,
    canonicalName: "Toei Animation",
    aliases: ["TOEI ANIMATION", "Toei Animation Co., Ltd.", "東映アニメーション"],
    officialWebsite: "https://www.toei-anim.co.jp/",
  }),
  createPendingEntry({
    anilistId: 21,
    canonicalName: "Studio Ghibli",
    aliases: ["Ghibli", "Studio Ghibli Inc.", "スタジオジブリ"],
    officialWebsite: "https://www.ghibli.jp/",
  }),
  createPendingEntry({
    anilistId: 28,
    canonicalName: "OLM",
    aliases: ["OLM, Inc.", "Oriental Light and Magic", "オー・エル・エム"],
    officialWebsite: "https://olm.co.jp/",
  }),
  createPendingEntry({
    anilistId: 37,
    canonicalName: "Studio Deen",
    aliases: ["Studio DEEN", "DEEN", "Studio Deen Co., Ltd.", "スタジオディーン"],
    officialWebsite: "https://www.deen.co.jp/",
  }),
  createPendingEntry({
    anilistId: 43,
    canonicalName: "ufotable",
    aliases: ["Ufotable", "ufotable, Inc.", "ユーフォーテーブル"],
    officialWebsite: "https://www.ufotable.com/",
  }),
  createPendingEntry({
    anilistId: 44,
    canonicalName: "Shaft",
    aliases: ["SHAFT", "Shaft Inc.", "シャフト"],
    officialWebsite: "https://www.shaft-web.co.jp/",
  }),
  createPendingEntry({
    anilistId: 56,
    canonicalName: "A-1 Pictures",
    aliases: ["A1 Pictures", "A-1 Pictures Inc.", "エー・ワン・ピクチャーズ"],
    officialWebsite: "https://a1p.jp/",
  }),
  createPendingEntry({
    anilistId: 73,
    canonicalName: "TMS Entertainment",
    aliases: ["TMS", "TMS Entertainment Co., Ltd.", "トムス・エンタテインメント"],
    officialWebsite: "https://www.tms-e.co.jp/",
  }),
  createPendingEntry({
    anilistId: 91,
    canonicalName: "feel.",
    aliases: ["feel", "Feel.", "feel. inc.", "フィール"],
    officialWebsite: "https://www.feel-ing.com/",
  }),
  createPendingEntry({
    anilistId: 95,
    canonicalName: "Doga Kobo",
    aliases: ["Doga Kobo, Inc.", "Dogakobo", "動画工房"],
    officialWebsite: "https://www.dogakobo.com/",
  }),
  createPendingEntry({
    anilistId: 112,
    canonicalName: "Brain's Base",
    aliases: ["Brains Base", "Brain's Base Inc.", "ブレインズ・ベース"],
    officialWebsite: "https://www.brainsbase.co.jp/",
  }),
  createPendingEntry({
    anilistId: 132,
    canonicalName: "P.A.WORKS",
    aliases: ["P.A. Works", "PA Works", "P.A.Works", "P.A. Works Corporation", "ピーエーワークス"],
    officialWebsite: "https://www.pa-works.jp/",
  }),
  createPendingEntry({
    anilistId: 251,
    canonicalName: "CoMix Wave Films",
    aliases: ["CoMix Wave", "Comix Wave Films", "CoMix Wave Films Inc.", "コミックス・ウェーブ・フィルム"],
    officialWebsite: "https://www.cwfilms.jp/",
  }),
  createPendingEntry({
    anilistId: 287,
    canonicalName: "David Production",
    aliases: ["david production", "David Production Inc.", "デイヴィッドプロダクション"],
    officialWebsite: "https://davidproduction.jp/",
  }),
  createPendingEntry({
    anilistId: 290,
    canonicalName: "Kinema Citrus",
    aliases: ["Kinema Citrus Co., Ltd.", "キネマシトラス"],
    officialWebsite: "https://kinemacitrus.biz/",
  }),
  createPendingEntry({
    anilistId: 300,
    canonicalName: "SILVER LINK.",
    aliases: ["Silver Link", "SILVER LINK", "SILVER LINK., Inc.", "シルバーリンク"],
    officialWebsite: "https://www.silverlink.co.jp/",
  }),
  createPendingEntry({
    anilistId: 314,
    canonicalName: "White Fox",
    aliases: ["WHITE FOX", "White Fox Co., Ltd.", "ホワイトフォックス"],
    officialWebsite: "https://www.w-fox.co.jp/",
  }),
  createPendingEntry({
    anilistId: 397,
    canonicalName: "Bridge",
    aliases: ["BRIDGE", "Bridge Inc.", "ブリッジ"],
    officialWebsite: "https://www.bridge-inc.co.jp/",
  }),
  createPendingEntry({
    anilistId: 418,
    canonicalName: "Studio Gokumi",
    aliases: ["Gokumi", "Studio Gokumi Co., Ltd.", "Studio五組"],
    officialWebsite: "https://www.gokumi.co.jp/",
  }),
  createPendingEntry({
    anilistId: 456,
    canonicalName: "Lerche",
    aliases: ["ラルケ"],
    officialWebsite: "https://www.lerche.jp/",
  }),
  createPendingEntry({
    anilistId: 569,
    canonicalName: "MAPPA",
    aliases: ["MAPPA Co., Ltd.", "Studio MAPPA", "株式会社MAPPA"],
    officialWebsite: "https://www.mappa.co.jp/",
  }),
  createPendingEntry({
    anilistId: 803,
    canonicalName: "TRIGGER",
    aliases: ["Trigger", "Studio Trigger", "Studio TRIGGER", "TRIGGER Inc.", "トリガー"],
    officialWebsite: "https://www.st-trigger.co.jp/",
  }),
  createPendingEntry({
    anilistId: 839,
    canonicalName: "LIDENFILMS",
    aliases: ["LIDEN FILMS", "Liden Films", "LIDENFILMS, Inc.", "ライデンフィルム"],
    officialWebsite: "https://lidenfilms.jp/",
  }),
  createPendingEntry({
    anilistId: 852,
    canonicalName: "Nexus",
    aliases: ["Studio Nexus", "Nexus Co., Ltd.", "ネクサス"],
    officialWebsite: "https://www.nexus-anime.jp/",
  }),
  createPendingEntry({
    anilistId: 858,
    canonicalName: "Wit Studio",
    aliases: ["WIT STUDIO", "WIT Studio", "Wit Studio, Inc.", "ウィットスタジオ"],
    officialWebsite: "https://www.witstudio.co.jp/",
  }),
  createPendingEntry({
    anilistId: 911,
    canonicalName: "Passione",
    aliases: ["PASSIONE", "Passione Co., Ltd.", "パッショーネ"],
    officialWebsite: "https://passione-anime.com/",
  }),
  createPendingEntry({
    anilistId: 1013,
    canonicalName: "C-Station",
    aliases: ["C-Station Co., Ltd.", "シーステーション"],
    officialWebsite: "https://cstation.jp/",
  }),
  createPendingEntry({
    anilistId: 1103,
    canonicalName: "TROYCA",
    aliases: ["Troyca", "TROYCA Inc.", "トロイカ"],
    officialWebsite: "https://troyca.jp/",
  }),
  createPendingEntry({
    anilistId: 1109,
    canonicalName: "Orange",
    aliases: ["orange", "Orange Co., Ltd.", "オレンジ"],
    officialWebsite: "https://www.orange-cg.com/",
  }),
  createPendingEntry({
    anilistId: 1195,
    canonicalName: "Pine Jam",
    aliases: ["PINE JAM", "Pine Jam Co., Ltd.", "パインジャム"],
    officialWebsite: "https://pinejam.co.jp/",
  }),
  createPendingEntry({
    anilistId: 1258,
    canonicalName: "Bandai Namco Pictures",
    aliases: ["BN Pictures", "Bandai Namco Pictures Inc.", "バンダイナムコピクチャーズ"],
    officialWebsite: "https://www.bn-pictures.co.jp/",
  }),
  createPendingEntry({
    anilistId: 1324,
    canonicalName: "Nut",
    aliases: ["NUT", "Studio NUT", "Nut Inc."],
    officialWebsite: "https://nut-inc.jp/",
  }),
  createPendingEntry({
    anilistId: 1345,
    canonicalName: "Zero-G",
    aliases: ["ZERO-G", "Zero-G Inc.", "ゼロジー"],
    officialWebsite: "https://zerog2.jp/",
  }),
  createPendingEntry({
    anilistId: 1442,
    canonicalName: "Project No.9",
    aliases: ["project No.9", "Project No. 9", "Project No.9 Inc.", "プロジェクトNo.9"],
    officialWebsite: "https://www.project-no9.com/",
  }),
  createPendingEntry({
    anilistId: 1591,
    canonicalName: "Science SARU",
    aliases: ["Science SARU Inc.", "サイエンスSARU"],
    officialWebsite: "https://www.sciencesaru.com/",
  }),
  createPendingEntry({
    anilistId: 1607,
    canonicalName: "Bibury Animation Studios",
    aliases: ["Bibury", "Bibury Animation Studio", "バイブリーアニメーションスタジオ"],
    officialWebsite: "https://bibury-st.com/",
  }),
  createPendingEntry({
    anilistId: 1650,
    canonicalName: "ENGI",
    aliases: ["ENGI Co., Ltd."],
    officialWebsite: "https://www.engi-st.jp/",
  }),
  createPendingEntry({
    anilistId: 1835,
    canonicalName: "CloverWorks",
    aliases: ["Clover Works", "CloverWorks Inc.", "クローバーワークス"],
    officialWebsite: "https://cloverworks.co.jp/",
  }),
  createPendingEntry({
    anilistId: 1993,
    canonicalName: "Studio Bind",
    aliases: ["Studio Bind Inc.", "スタジオバインド"],
    officialWebsite: "https://studio-bind.jp/",
  }),
  createPendingEntry({
    anilistId: 7137,
    canonicalName: "Bandai Namco Filmworks",
    aliases: ["Bandai Namco Filmworks Inc.", "バンダイナムコフィルムワークス"],
    officialWebsite: "https://www.bnfw.co.jp/",
  }),
];

const ENTRY_BY_ANILIST_ID = new Map<number, StudioRegistryEntry>();
const ENTRY_BY_EXACT_NAME = new Map<string, StudioRegistryEntry>();
const ENTRY_BY_NORMALIZED_NAME = new Map<string, StudioRegistryEntry>();

export function normalizeStudioIdentifier(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/\b(co\.,?\s*ltd\.?|inc\.?|corp\.?|corporation|ltd\.?|llc|k\.k\.)\b/gi, "")
    .replace(/[.,'’"!?()[\]{}]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

for (const entry of STUDIO_REGISTRY) {
  ENTRY_BY_ANILIST_ID.set(entry.anilistId, entry);
  const allNames = [entry.canonicalName, ...entry.aliases];
  for (const name of allNames) {
    const exact = name.trim().toLowerCase();
    if (exact && !ENTRY_BY_EXACT_NAME.has(exact)) {
      ENTRY_BY_EXACT_NAME.set(exact, entry);
    }
    const normalized = normalizeStudioIdentifier(name);
    if (normalized && !ENTRY_BY_NORMALIZED_NAME.has(normalized)) {
      ENTRY_BY_NORMALIZED_NAME.set(normalized, entry);
    }
  }
}

export function resolveStudioEntry(
  ...identifiers: Array<string | number | null | undefined>
): StudioRegistryEntry | null {
  for (const raw of identifiers) {
    if (raw === null || raw === undefined) continue;

    if (typeof raw === "number") {
      if (Number.isInteger(raw) && raw > 0) {
        const byId = ENTRY_BY_ANILIST_ID.get(raw);
        if (byId) return byId;
      }
      continue;
    }

    const trimmed = String(raw).trim();
    if (!trimmed) continue;

    const numericMatch = /^(?:anilist-)?(\d+)$/i.exec(trimmed);
    if (numericMatch) {
      const id = Number(numericMatch[1]);
      if (Number.isInteger(id) && id > 0) {
        const byId = ENTRY_BY_ANILIST_ID.get(id);
        if (byId) return byId;
      }
    }

    const exact = trimmed.toLowerCase();
    const byExact = ENTRY_BY_EXACT_NAME.get(exact);
    if (byExact) return byExact;

    const normalized = normalizeStudioIdentifier(trimmed);
    if (normalized) {
      const byNorm = ENTRY_BY_NORMALIZED_NAME.get(normalized);
      if (byNorm) return byNorm;
    }
  }

  return null;
}

export function getConfiguredImageKitEndpoint(
  overrideEndpoint?: string | null,
): string | null {
  const viteEndpoint =
    typeof import.meta !== "undefined" &&
    (import.meta as unknown as { env?: Record<string, string | undefined> }).env
      ? (import.meta as unknown as { env?: Record<string, string | undefined> }).env!
          .VITE_IMAGEKIT_URL_ENDPOINT
      : undefined;
  const procEndpoint =
    typeof process !== "undefined" && process.env
      ? process.env.VITE_IMAGEKIT_URL_ENDPOINT || process.env.IMAGEKIT_URL_ENDPOINT
      : undefined;

  const raw = (overrideEndpoint ?? viteEndpoint ?? procEndpoint ?? "").trim();
  if (!raw) return null;

  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return null;
    }
    return raw.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

export function buildStudioImageKitUrl(
  anilistId: number,
  endpoint?: string | null,
  options?: {
    version?: string | number | null;
    size?: number;
  },
): string | null {
  if (!Number.isInteger(anilistId) || anilistId <= 0) {
    return null;
  }
  const cleanEndpoint = getConfiguredImageKitEndpoint(endpoint);
  if (!cleanEndpoint) {
    return null;
  }

  const baseUrl = `${cleanEndpoint}/${getStudioImageKitPath(anilistId)}`;
  try {
    const parsed = new URL(baseUrl);
    if (
      typeof options?.size === "number" &&
      Number.isFinite(options.size) &&
      options.size > 0
    ) {
      const side = Math.min(Math.max(Math.round(options.size), 32), 1024);
      parsed.searchParams.set("tr", `w-${side},h-${side},c-at_max`);
    }
    if (
      options?.version !== null &&
      options?.version !== undefined &&
      String(options.version).trim()
    ) {
      parsed.searchParams.set("v", String(options.version).trim());
    }
    return parsed.toString();
  } catch {
    return baseUrl;
  }
}

export function isGeneratedStudioDataUri(
  url: string | null | undefined,
): boolean {
  if (!url || typeof url !== "string") return false;
  const lower = url.trim().toLowerCase();
  return lower.startsWith("data:") || lower.startsWith("blob:");
}

export function isImageKitStudioUrl(
  url: string | null | undefined,
): boolean {
  if (!url || typeof url !== "string") return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    return (
      (parsed.protocol === "https:" || parsed.protocol === "http:") &&
      (host === "ik.imagekit.io" || host.endsWith(".imagekit.io"))
    );
  } catch {
    return false;
  }
}

export function isDisallowedStudioImageUrl(
  url: string | null | undefined,
): boolean {
  if (!url || typeof url !== "string") return true;
  const trimmed = url.trim();
  if (!trimmed) return true;
  const lower = trimmed.toLowerCase();

  if (lower.startsWith("data:") || lower.startsWith("blob:")) {
    return true;
  }

  if (
    lower.includes("s4.anilist.co/file/anilistcdn/") ||
    lower.includes("anilist.co/file/anilistcdn/") ||
    lower.includes("/assets/placeholder-cover.webp")
  ) {
    return true;
  }

  return false;
}

export function isPermanentStudioImageUrl(
  url: string | null | undefined,
): boolean {
  if (isDisallowedStudioImageUrl(url)) return false;
  const trimmed = url!.trim();
  if (trimmed.startsWith("/assets/")) return true;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

export function getStudioRegistryStats() {
  let authorizedAssetsCount = 0;
  let pendingAuthorizationCount = 0;
  for (const entry of STUDIO_REGISTRY) {
    if (
      entry.hasOfficialAsset &&
      entry.source.authorizationStatus === "authorized"
    ) {
      authorizedAssetsCount += 1;
    } else {
      pendingAuthorizationCount += 1;
    }
  }
  return {
    totalStudios: STUDIO_REGISTRY.length,
    authorizedAssetsCount,
    pendingAuthorizationCount,
  };
}
