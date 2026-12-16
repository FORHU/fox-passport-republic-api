import { readFileSync } from "node:fs";
import { passwordPolicyError } from "../../src/utils/password-policy";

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

/**
 * Why `what` may not write to `DATABASE_URL`, or null when it may: a local
 * database, in development or test. `ALLOW_SEED=1` allows a shared one,
 * deliberately and per run, but never with NODE_ENV=production.
 */
export function seedTargetProblem(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const nodeEnv = env.NODE_ENV ?? "development";
  if (nodeEnv === "production") return 'NODE_ENV is "production"';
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
