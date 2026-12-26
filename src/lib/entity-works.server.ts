import {
  getCompanyWorksFromEntitiesDb,
  getPersonWorksFromEntitiesDb,
  getStudioWorksFromEntitiesDb,
  isFourDbEntitiesRuntimeReady,
} from "@/lib/turso-entities-read.server";
import type { EntityWorksData } from "@/lib/entity-works";
import type { EntityWorksServerResponse } from "@/lib/entity-works.functions";

export function executeGetEntitiesRuntimeConfigured(): { configured: boolean } {
  return { configured: isFourDbEntitiesRuntimeReady() };
}

export async function executeGetStudioWorksFromDb(data: {
  name: string;
  id?: string | number | null;
}): Promise<EntityWorksServerResponse> {
  const configured = isFourDbEntitiesRuntimeReady();
  if (!configured) {
    return { configured: false, data: null };
  }
  try {
    const result = await getStudioWorksFromEntitiesDb(data.name, data.id ?? null);
    if (!result) {
      console.warn(
        "[executeGetStudioWorksFromDb] Estúdio ausente em hikari-entities:",
        data.name,
      );
    }
    return { configured: true, data: result };
  } catch (err) {
    console.warn(
      "[executeGetStudioWorksFromDb] Erro ao consultar hikari-entities (sem fallback externo):",
      err instanceof Error ? err.message : String(err),
    );
    return {
      configured: true,
      data: {
        kind: "studio",
        name: data.name,
        subtitle: "Estúdio de animação",
        studioAnimes: [],
        error:
          "Não foi possível carregar as produções deste estúdio no catálogo local. Tente novamente.",
      },
    };
  }
}

export async function executeGetCompanyWorksFromDb(data: {
  name: string;
  id?: string | number | null;
}): Promise<EntityWorksServerResponse> {
  const configured = isFourDbEntitiesRuntimeReady();
  if (!configured) {
    return { configured: false, data: null };
  }
  try {
    const result = await getCompanyWorksFromEntitiesDb(data.name, data.id ?? null);
    if (!result) {
      console.warn(
        "[executeGetCompanyWorksFromDb] Empresa ausente em hikari-entities:",
        data.name,
      );
    }
    return { configured: true, data: result };
  } catch (err) {
    console.warn(
      "[executeGetCompanyWorksFromDb] Erro ao consultar hikari-entities (sem fallback externo):",
      err instanceof Error ? err.message : String(err),
    );
    return {
      configured: true,
      data: {
        kind: "studio",
        name: data.name,
        subtitle: "Produtora / Empresa",
        studioAnimes: [],
        error:
          "Não foi possível carregar as produções desta empresa no catálogo local. Tente novamente.",
      },
    };
  }
}

export async function executeGetPersonWorksFromDb(data: {
  name: string;
  id?: string | number | null;
  prefer: "dublador" | "staff";
}): Promise<EntityWorksServerResponse> {
  const configured = isFourDbEntitiesRuntimeReady();
  if (!configured) {
    return { configured: false, data: null };
  }
  try {
    const result = await getPersonWorksFromEntitiesDb(
      data.name,
      data.id ?? null,
      data.prefer,
    );
    if (!result) {
      console.warn(
        "[executeGetPersonWorksFromDb] Pessoa ausente em hikari-entities:",
        data.name,
      );
    }
    return { configured: true, data: result };
  } catch (err) {
    console.warn(
      "[executeGetPersonWorksFromDb] Erro ao consultar hikari-entities (sem fallback externo):",
      err instanceof Error ? err.message : String(err),
    );
    return {
      configured: true,
      data: {
        kind: data.prefer,
        name: data.name,
        subtitle:
          data.prefer === "dublador"
            ? "Dublador(a) / Ator de voz"
            : "Direção e equipe técnica",
        dubladorWorks: [],
        staffWorks: [],
        error:
          "Não foi possível carregar os animes relacionados no catálogo local. Tente novamente.",
      },
    };
  }
}
