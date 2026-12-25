import { getSql, isLegacyCoreDisabled, type Sql } from "@/lib/db";
import { getCore2Sql, isCore2FeatureEnabled } from "@/lib/core2-db";
import { getHikariAdminSql } from "@/lib/hikari-admin-db.server";

export interface CommentsAuxClients {
  /** Cliente do CORE legado — apenas quando injetado em testes ou em dev/test local. Sempre null em produção. */
  legacyCoreSql: Sql | null;
  /** HIKARI ADMIN (admin_settings, catalog_anime, catalog_episode, aliases). */
  adminSql: Sql | null;
  /** HIKARI CORE 2 ("user") quando o módulo auth estiver habilitado. */
  authSql: Sql | null;
}

/**
 * Resolve exclusivamente bancos independentes (HIKARI ADMIN / HIKARI CORE 2) em
 * produção para apoiar o domínio HIKARI COMMENTS — sem jamais chamar getSql() ou
 * fazer fallback silencioso para o Neon CORE antigo (DATABASE_URL).
 */
export async function resolveCommentsAuxClients(
  getSqlOverride?: () => Promise<Sql>,
): Promise<CommentsAuxClients> {
  if (getSqlOverride) {
    const sql = await getSqlOverride();
    return { legacyCoreSql: sql, adminSql: sql, authSql: sql };
  }

  if (!isLegacyCoreDisabled()) {
    const sql = await getSql();
    return { legacyCoreSql: sql, adminSql: sql, authSql: sql };
  }

  const [adminResult, authResult] = await Promise.allSettled([
    getHikariAdminSql(),
    isCore2FeatureEnabled("auth") ? getCore2Sql() : Promise.resolve(null),
  ]);

  return {
    legacyCoreSql: null,
    adminSql: adminResult.status === "fulfilled" ? adminResult.value : null,
    authSql: authResult.status === "fulfilled" ? authResult.value : null,
  };
}
