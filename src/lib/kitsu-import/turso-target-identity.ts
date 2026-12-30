/**
 * Canonicalizes supported Turso URLs for safe destination comparisons.
 * libsql:// and https:// are transport aliases for the same Turso endpoint.
 * Credentials, query strings and fragments are forbidden in database URLs.
 */
export function normalizeTursoTargetUrl(raw: string): string {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error("URL Turso ausente.");
  }

  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new Error("URL Turso inválida.");
  }

  if (parsed.protocol !== "libsql:" && parsed.protocol !== "https:") {
    throw new Error(`Protocolo Turso não permitido: ${parsed.protocol}`);
  }
  if (!parsed.hostname || parsed.username || parsed.password || parsed.search || parsed.hash ||
      (parsed.pathname !== "" && parsed.pathname !== "/")) {
    throw new Error("URL Turso contém host ausente ou componentes não permitidos.");
  }

  const hostname = parsed.hostname.toLowerCase().replace(/\.$/, "");
  const port = parsed.port && parsed.port !== "443" ? `:${parsed.port}` : "";
  const pathname = parsed.pathname.replace(/\/+$/, "");
  return `https://${hostname}${port}${pathname}`;
}

/**
 * Turso endpoints can use either the legacy <database>-<org>.turso.io form
 * or the regional <database>-<org>.<aws-region>.turso.io form.
 * In both cases the first hostname label must identify the expected database.
 */
export function assertTursoUrlMatchesDatabase(
  raw: string,
  expectedDatabaseName: string,
): void {
  const normalized = normalizeTursoTargetUrl(raw);
  const hostname = new URL(normalized).hostname;
  const expected = expectedDatabaseName.toLowerCase();
  const hostnameLabels = hostname.split(".");
  const databaseLabelMatches =
    hostnameLabels[0] === expected || hostnameLabels[0]?.startsWith(`${expected}-`);

  // Turso endpoints may include one or more routing/region labels between
  // the database-org label and turso.io. Validate the database label exactly
  // while accepting those provider-managed regional hostname variants.
  const isLegacyTursoDomain =
    hostnameLabels.length === 3 &&
    hostnameLabels[1] === "turso" &&
    hostnameLabels[2] === "io";

  const isRegionalTursoDomain =
    hostnameLabels.length >= 4 &&
    hostnameLabels[hostnameLabels.length - 2] === "turso" &&
    hostnameLabels[hostnameLabels.length - 1] === "io" &&
    hostnameLabels.slice(1, -2).every((label) => /^[a-z0-9-]+$/.test(label));

  const isTursoDomain = isLegacyTursoDomain || isRegionalTursoDomain;

  if (!databaseLabelMatches || !isTursoDomain) {
    throw new Error(
      `Destino Turso incorreto: hostname não identifica o banco esperado ${expectedDatabaseName}.`,
    );
  }
}
