import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import {
  getCompanyWorksFromEntitiesDb,
  getPersonWorksFromEntitiesDb,
  getStudioWorksFromEntitiesDb,
  isFourDbEntitiesRuntimeReady,
} from "@/lib/turso-entities-read.server";
import type { EntityWorksData } from "@/lib/entity-works";

export interface EntityWorksServerResponse {
  configured: boolean;
  data: EntityWorksData | null;
}

const entityWorkInputSchema = z.object({
  name: z.string().min(1).max(200),
  id: z.union([z.string(), z.number()]).nullable().optional(),
});

export const fetchEntitiesRuntimeConfigured = createServerFn({ method: "GET" }).handler(
  async (): Promise<{ configured: boolean }> => ({
    configured: isFourDbEntitiesRuntimeReady(),
  }),
);

export const fetchStudioWorksFromDb = createServerFn({ method: "GET" })
  .validator(entityWorkInputSchema)
  .handler(async ({ data }): Promise<EntityWorksServerResponse> => {
    const configured = isFourDbEntitiesRuntimeReady();
    if (!configured) {
      return { configured: false, data: null };
    }
    try {
      const result = await getStudioWorksFromEntitiesDb(data.name, data.id ?? null);
      if (!result) {
        console.warn("[fetchStudioWorksFromDb] Estúdio ausente em hikari-entities:", data.name);
      }
      return { configured: true, data: result };
    } catch (err) {
      console.warn(
        "[fetchStudioWorksFromDb] Erro ao consultar hikari-entities (sem fallback externo):",
        err instanceof Error ? err.message : String(err),
      );
      return {
        configured: true,
        data: {
          kind: "studio",
          name: data.name,
          subtitle: "Estúdio de animação",
          studioAnimes: [],
        },
      };
    }
  });

export const fetchCompanyWorksFromDb = createServerFn({ method: "GET" })
  .validator(entityWorkInputSchema)
  .handler(async ({ data }): Promise<EntityWorksServerResponse> => {
    const configured = isFourDbEntitiesRuntimeReady();
    if (!configured) {
      return { configured: false, data: null };
    }
    try {
      const result = await getCompanyWorksFromEntitiesDb(data.name, data.id ?? null);
      if (!result) {
        console.warn("[fetchCompanyWorksFromDb] Empresa ausente em hikari-entities:", data.name);
      }
      return { configured: true, data: result };
    } catch (err) {
      console.warn(
        "[fetchCompanyWorksFromDb] Erro ao consultar hikari-entities (sem fallback externo):",
        err instanceof Error ? err.message : String(err),
      );
      return {
        configured: true,
        data: {
          kind: "studio",
          name: data.name,
          subtitle: "Produtora / Empresa",
          studioAnimes: [],
        },
      };
    }
  });

export const fetchPersonWorksFromDb = createServerFn({ method: "GET" })
  .validator(
    entityWorkInputSchema.extend({
      prefer: z.enum(["dublador", "staff"]).optional().default("dublador"),
    }),
  )
  .handler(async ({ data }): Promise<EntityWorksServerResponse> => {
    const configured = isFourDbEntitiesRuntimeReady();
    if (!configured) {
      return { configured: false, data: null };
    }
    try {
      const result = await getPersonWorksFromEntitiesDb(data.name, data.id ?? null, data.prefer);
      if (!result) {
        console.warn("[fetchPersonWorksFromDb] Pessoa ausente em hikari-entities:", data.name);
      }
      return { configured: true, data: result };
    } catch (err) {
      console.warn(
        "[fetchPersonWorksFromDb] Erro ao consultar hikari-entities (sem fallback externo):",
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
        },
      };
    }
  });
