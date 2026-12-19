/** Shared by runtime, Prisma commands, tests, and seeders. Never print URLs. */
export const LOCAL_DB_HOSTS = new Set([
  "localhost",
  "127.0.0.1",
  "::1",
  "postgres",
  "local_postgres",
]);

export function localDatabaseProblem(url: string | undefined): string | null {
  if (!url) return "DATABASE_URL is not set";
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "DATABASE_URL could not be parsed";
  }
  if (!["postgres:", "postgresql:"].includes(parsed.protocol)) {
    return "DATABASE_URL must use postgres or postgresql";
  }
  // libpq query parameters can override a local-looking hostname.
  if (parsed.searchParams.has("host") || parsed.searchParams.has("hostaddr")) {
    return "DATABASE_URL names its host in the query string";
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  return LOCAL_DB_HOSTS.has(host)
    ? null
    : `DATABASE_URL points at "${host}", which is not a local database`;
}

export function assertLocalDatabase(
  operation: string,
  env: NodeJS.ProcessEnv = process.env,
  force = false,
): void {
  if (!force && env.NODE_ENV === "production") return;
  if (env.ALLOW_REMOTE_DB === "1") return;
  const problem = localDatabaseProblem(env.DATABASE_URL);
  if (problem)
    throw new Error(
      `Refusing ${operation}: ${problem}. Set ALLOW_REMOTE_DB=1 only for an explicitly authorized remote run.`,
    );
}

export function assertTestDatabase(env: NodeJS.ProcessEnv = process.env): void {
  assertLocalDatabase("tests", env, true);
  let name = "";
  try {
    const parsed = new URL(env.DATABASE_URL ?? "");
    // Require an unambiguous database path rather than alternate database options.
    if (
      parsed.searchParams.has("database") ||
      parsed.searchParams.has("dbname")
    ) {
      throw new Error("database override");
    }
    name = decodeURIComponent(parsed.pathname.slice(1));
  } catch {
    throw new Error("Refusing tests: DATABASE_URL could not be parsed");
  }
  if (!name.endsWith("_test")) {
    throw new Error(
      "Refusing tests: DATABASE_URL must name a database ending in _test. Set it in .env.test.local; automatic renaming is disabled.",
    );
  }
}
