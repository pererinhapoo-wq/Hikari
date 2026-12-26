import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import {
  getCompanyWorksFromEntitiesDb,
  getPersonWorksFromEntitiesDb,
  getStudioWorksFromEntitiesDb,
} from "@/lib/turso-entities-read.server";

const entityWorkInputSchema = z.object({
  name: z.string().min(1).max(200),
  id: z.union([z.string(), z.number()]).nullable().optional(),
});

export const fetchStudioWorksFromDb = createServerFn({ method: "GET" })
  .validator(entityWorkInputSchema)
  .handler(async ({ data }) => {
    try {
      return await getStudioWorksFromEntitiesDb(data.name, data.id ?? null);
    } catch {
      return null;
    }
  });

export const fetchCompanyWorksFromDb = createServerFn({ method: "GET" })
  .validator(entityWorkInputSchema)
  .handler(async ({ data }) => {
    try {
      return await getCompanyWorksFromEntitiesDb(data.name, data.id ?? null);
    } catch {
      return null;
    }
  });

export const fetchPersonWorksFromDb = createServerFn({ method: "GET" })
  .validator(
    entityWorkInputSchema.extend({
      prefer: z.enum(["dublador", "staff"]).optional().default("dublador"),
    }),
  )
  .handler(async ({ data }) => {
    try {
      return await getPersonWorksFromEntitiesDb(data.name, data.id ?? null, data.prefer);
    } catch {
      return null;
    }
  });
