import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import type { EntityWorksData } from "@/lib/entity-works";

export interface EntityWorksServerResponse {
  configured: boolean;
  data: EntityWorksData | null;
}

const entityWorkInputSchema = z.object({
  name: z.string().min(1).max(200),
  id: z.union([z.string(), z.number()]).nullable().optional(),
});

/**
 * Ponte RPC segura para o TanStack Start: nenhum módulo `*.server.*` é importado
 * no topo deste arquivo. Os imports server-only ocorrem exclusivamente dentro
 * dos handlers executados no servidor.
 */
export const fetchEntitiesRuntimeConfigured = createServerFn({
  method: "GET",
}).handler(async (): Promise<{ configured: boolean }> => {
  const { executeGetEntitiesRuntimeConfigured } = await import(
    "@/lib/entity-works.server"
  );
  return executeGetEntitiesRuntimeConfigured();
});

export const fetchStudioWorksFromDb = createServerFn({ method: "GET" })
  .validator(entityWorkInputSchema)
  .handler(async ({ data }): Promise<EntityWorksServerResponse> => {
    const { executeGetStudioWorksFromDb } = await import(
      "@/lib/entity-works.server"
    );
    return executeGetStudioWorksFromDb(data);
  });

export const fetchCompanyWorksFromDb = createServerFn({ method: "GET" })
  .validator(entityWorkInputSchema)
  .handler(async ({ data }): Promise<EntityWorksServerResponse> => {
    const { executeGetCompanyWorksFromDb } = await import(
      "@/lib/entity-works.server"
    );
    return executeGetCompanyWorksFromDb(data);
  });

export const fetchPersonWorksFromDb = createServerFn({ method: "GET" })
  .validator(
    entityWorkInputSchema.extend({
      prefer: z.enum(["dublador", "staff"]).optional().default("dublador"),
    }),
  )
  .handler(async ({ data }): Promise<EntityWorksServerResponse> => {
    const { executeGetPersonWorksFromDb } = await import(
      "@/lib/entity-works.server"
    );
    return executeGetPersonWorksFromDb(data);
  });
