import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import type { EntityWorksData } from "@/lib/entity-works";
import type {
  SearchCharacterItem,
  SearchEntitiesResult,
  SearchPersonItem,
} from "@/lib/search-entities";

export const fetchLocalStudioWorksFn = createServerFn({
  method: "GET",
})
  .validator(
    z.object({
      studioName: z.string(),
      studioId: z.union([z.string(), z.number()]).nullable().optional(),
    }),
  )
  .handler(async ({ data }): Promise<EntityWorksData> => {
    const { queryStudioWorksLocal } = await import("@/lib/entity-works.server");
    return queryStudioWorksLocal({
      studioName: data.studioName,
      studioId: data.studioId ?? null,
    });
  });

export const fetchLocalPersonWorksFn = createServerFn({
  method: "GET",
})
  .validator(
    z.object({
      personName: z.string(),
      personId: z.union([z.string(), z.number()]).nullable().optional(),
      prefer: z.enum(["dublador", "staff"]).optional(),
    }),
  )
  .handler(async ({ data }): Promise<EntityWorksData> => {
    const { queryPersonWorksLocal } = await import("@/lib/entity-works.server");
    return queryPersonWorksLocal({
      personName: data.personName,
      personId: data.personId ?? null,
      prefer: data.prefer ?? "dublador",
    });
  });

export const searchLocalCharactersFn = createServerFn({
  method: "GET",
})
  .validator(
    z.object({
      query: z.string(),
      page: z.number().int().min(1).optional(),
      perPage: z.number().int().min(1).max(48).optional(),
    }),
  )
  .handler(async ({ data }): Promise<SearchEntitiesResult<SearchCharacterItem>> => {
    const { queryCharactersLocal } = await import("@/lib/entity-works.server");
    return queryCharactersLocal({
      query: data.query,
      page: data.page ?? 1,
      perPage: data.perPage ?? 18,
    });
  });

export const searchLocalPeopleFn = createServerFn({
  method: "GET",
})
  .validator(
    z.object({
      query: z.string(),
      page: z.number().int().min(1).optional(),
      perPage: z.number().int().min(1).max(48).optional(),
    }),
  )
  .handler(async ({ data }): Promise<SearchEntitiesResult<SearchPersonItem>> => {
    const { queryPeopleLocal } = await import("@/lib/entity-works.server");
    return queryPeopleLocal({
      query: data.query,
      page: data.page ?? 1,
      perPage: data.perPage ?? 18,
    });
  });
