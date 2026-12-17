import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { passwordPolicyError } from "../../src/utils/password-policy";

type SeedTargetQuery = {
  query<T extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
  ): Promise<{ rows: T[] }>;
};

type SeedDatabaseIdentity = {
  database_name: string;
  database_oid: number;
  server_address: string | null;
  server_port: number | null;
  seed_marker: string | null;
};

export function seedDatabaseFingerprint(
  identity: SeedDatabaseIdentity,
): string {
  const canonical = [
    identity.server_address ?? "unix-socket",
    identity.server_port,
    identity.database_oid,
    identity.database_name,
  ].join("\u0000");
  return createHash("sha256").update(canonical).digest("hex");
}

export function seedDatabaseMarkerProblem(
  identity: SeedDatabaseIdentity,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const runtimeEnv = env.NODE_ENV;
  if (runtimeEnv !== "development" && runtimeEnv !== "test") {
    return "NODE_ENV must be explicitly development or test";
  }

  const fields = new Map<string, string>();
  for (const line of identity.seed_marker?.split(/\r?\n/) ?? []) {
    const match =
      /^(foxpassport_seed_environment|foxpassport_seed_target_id|foxpassport_seed_identity)=([A-Za-z0-9_-]+)$/.exec(
        line.trim(),
      );
    if (!match || fields.has(match[1]))
      return "database seed marker is missing or malformed";
    fields.set(match[1], match[2]);
  }

  const targetId = fields.get("foxpassport_seed_target_id");
  const expectedIdentity = fields.get("foxpassport_seed_identity");
  const authorizedEnvironment = fields.get("foxpassport_seed_environment");
  if (!targetId || !expectedIdentity || !authorizedEnvironment) {
    return "database has no complete seed authorization marker";
  }
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      targetId,
    )
  ) {
    return "database seed target ID is invalid";
  }
  if (env.SEED_DATABASE_TARGET_ID !== targetId) {
    return "SEED_DATABASE_TARGET_ID does not authorize this database";
  }
  if (authorizedEnvironment !== runtimeEnv) {
    return "database authorization environment does not match NODE_ENV";
  }
  if (expectedIdentity !== seedDatabaseFingerprint(identity)) {
    return "connected database identity does not match its authorization marker";
  }
  return null;
}

/** Checks owner-provisioned database authorization against the live connection. */
export async function assertSeedDatabaseTarget(
  queryable: SeedTargetQuery,
  what: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  try {
    const result = await queryable.query<SeedDatabaseIdentity>(
      `SELECT current_database() AS database_name,
              d.oid::int AS database_oid,
              inet_server_addr()::text AS server_address,
              inet_server_port() AS server_port,
              shobj_description(d.oid, 'pg_database') AS seed_marker
         FROM pg_database d
        WHERE d.datname = current_database()`,
    );
    const identity = result.rows[0];
    const problem = identity
      ? seedDatabaseMarkerProblem(identity, env)
      : "connected database identity could not be read";
    if (problem) throw new Error(problem);
  } catch {
    console.error(
      `Refusing to run ${what}: database authorization could not be verified. No database writes were made.`,
    );
    process.exit(1);
  }
}

/**
 * What every seed script checks before it writes: where it writes, and the
 * password its accounts get.
 *
 * The seeds have no password of their own. One written into this repository
 * would be readable by anyone, and so would every account seeded with it. The
 * password comes from the environment of whoever runs the seed, and a seed
 * without one stops before it writes anything.
 */

/**
 * Hosts a seed is willing to write to. `postgres` and `local_postgres` cover
 * docker-compose, where the database is reached by service name.
 */
export const LOCAL_DB_HOSTS = new Set([
  "localhost",
  "127.0.0.1",
  "::1",
  "postgres",
  "local_postgres",
]);

/** Production must stay off limits even when a standalone seed opts in. */
export function productionSeedProblem(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  return env.NODE_ENV === "production" ? 'NODE_ENV is "production"' : null;
}

/** Standalone seeders use this before honoring ALLOW_SEED. */
export function assertNotProductionSeed(
  what: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const problem = productionSeedProblem(env);
  if (!problem) return;
  console.error(
    `\n❌ Refusing to run ${what}: ${problem}.\n\n` +
      "   ALLOW_SEED=1 never permits production seeding.\n",
  );
  process.exit(1);
}

/**
 * Why `what` may not write to `DATABASE_URL`, or null when it may: a local
 * database, in development or test. `ALLOW_SEED=1` allows a shared one,
 * deliberately and per run, but never with NODE_ENV=production.
 */
export function seedTargetProblem(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const productionProblem = productionSeedProblem(env);
  if (productionProblem) return productionProblem;
  const nodeEnv = env.NODE_ENV ?? "development";
  if (env.ALLOW_SEED === "1") return null;
  if (nodeEnv !== "development" && nodeEnv !== "test") {
    return `NODE_ENV is "${nodeEnv}", not development or test`;
  }
  const url = env.DATABASE_URL;
  if (!url) return "DATABASE_URL is not set";
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "DATABASE_URL could not be parsed";
  }
  // pg connects to a `host` or `hostaddr` given in the query string, not to
  // the one before the database name, so a local-looking URL could reach
  // a shared database.
  if (parsed.searchParams.has("host") || parsed.searchParams.has("hostaddr")) {
    return "DATABASE_URL names its host in the query string";
  }
  const hostname = parsed.hostname;
  if (!LOCAL_DB_HOSTS.has(hostname)) {
    return `DATABASE_URL points at "${hostname}", which is not a local database`;
  }
  return null;
}

/** Exits before anything is written when `seedTargetProblem` finds one. */
export function assertLocalSeedTarget(what: string): void {
  const problem = seedTargetProblem();
  if (problem) {
    console.error(
      `\n❌ Refusing to run ${what}: ${problem}\n\n` +
        "   Seeds create working accounts, including an administrator. Run them\n" +
        "   against a local database. To write to a shared one on purpose:\n" +
        "   ALLOW_SEED=1 (never with NODE_ENV=production).\n",
    );
    process.exit(1);
  }
  if (process.env.ALLOW_SEED === "1") {
    console.warn(
      `⚠️  ALLOW_SEED=1: running ${what} against a non-local database on purpose.`,
    );
  }
}

/** Why `password` can't be a seed password, or null when it can. */
export function seedPasswordProblem(password: string | undefined) {
  if (!password) {
    return "Set SEED_PASSWORD: the seeds have no built-in password";
  }
  const error = passwordPolicyError(password);
  return error ? `SEED_PASSWORD: ${error}` : null;
}

/**
 * The password the seeded accounts get, from `SEED_PASSWORD`. Meets the
 * same policy as any other password (src/utils/password-policy.ts). Throws
 * when it is missing or too weak, so nothing is seeded without one. Never
 * printed.
 */
export function seedPassword(env: NodeJS.ProcessEnv = process.env): string {
  const password = env.SEED_PASSWORD;
  const problem = seedPasswordProblem(password);
  if (problem) throw new Error(problem);
  return password as string;
}

/**
 * The password of one existing account, for scripts that sign in as seeded
 * accounts (reels-remote). `SEED_PASSWORDS_FILE` names a JSON file of
 * `{ "<email>": "<password>" }`, such as the one `rotate-seed-logins` writes,
 * for accounts that each have their own password; otherwise `SEED_PASSWORD`.
 */
export function seedPasswordFor(
  email: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const file = env.SEED_PASSWORDS_FILE;
  if (file) {
    const map = JSON.parse(readFileSync(file, "utf8")) as Record<
      string,
      unknown
    >;
    const password = map[email.toLowerCase()];
    if (typeof password !== "string" || !password) {
      throw new Error(`SEED_PASSWORDS_FILE has no password for ${email}`);
    }
    return password;
  }
  return seedPassword(env);
}
