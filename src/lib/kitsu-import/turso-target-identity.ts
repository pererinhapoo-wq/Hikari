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
 * Turso database URLs encode the database name as the first hostname label.
 * Require the exact logical database prefix; a merely distinct URL is not enough.
 */
export function assertTursoUrlMatchesDatabase(
  raw: string,
  expectedDatabaseName: string,
): void {
  const normalized = normalizeTursoTargetUrl(raw);
  const hostname = new URL(normalized).hostname;
  const expected = expectedDatabaseName.toLowerCase();
  const hostnameLabels = hostname.split(".");
  const matchesDatabase =
    hostnameLabels.length === 3 &&
    hostnameLabels[2] === "io" &&
    hostnameLabels[1] === "turso" &&
    (hostnameLabels[0] === expected || hostnameLabels[0].startsWith(`${expected}-`));

  if (!matchesDatabase) {
    throw new Error(
      `Destino Turso incorreto: hostname não identifica o banco esperado ${expectedDatabaseName}.`,
    );
  }
}
