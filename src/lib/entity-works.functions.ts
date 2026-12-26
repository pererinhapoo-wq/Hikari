import { createServerFn } from "@tanstack/react-start";
import type { EntityWorksData } from "@/lib/entity-works";

type PersonWorksInput = {
  personName: string;
  prefer: "dublador" | "staff";
};

/**
 * Resolve dubladores e equipe técnica no servidor do Hikari.
 * As consultas Tenrai/Kitsu não são executadas no navegador e não usam
 * banco de dados, Redis ou cache persistente.
 */
export const getPersonWorksFromServer = createServerFn({
  method: "GET",
})
  .inputValidator((input: PersonWorksInput) => {
    const personName =
      typeof input?.personName === "string" ? input.personName.trim() : "";

    if (!personName || personName.length > 160) {
      throw new Error("Nome de profissional inválido.");
    }

    if (input.prefer !== "dublador" && input.prefer !== "staff") {
      throw new Error("Tipo de produção inválido.");
    }

    return { personName, prefer: input.prefer };
  })
  .handler(async ({ data }): Promise<EntityWorksData> => {
    const { getPersonWorks } = await import("@/lib/entity-works");
    return getPersonWorks(data.personName, null, data.prefer);
  });
