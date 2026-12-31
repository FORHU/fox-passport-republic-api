import { vi } from "vitest";
import { readTestSession } from "./helpers/test-session";
import path from "node:path";
import { loadTestEnvironment } from "./helpers/test-environment";

/**
 * Runs before any test module is imported, which is the only moment this can
 * work: `src/utils/prisma.ts` builds its pool from `DATABASE_URL` the first
 * time anything imports it, and a spec's own imports are evaluated before its
 * body. Setting the variable from inside a spec would be too late.
 *
 * `.env.test.local` points the suite at a database of its own. It is
 * gitignored, because it holds a connection string; `.env.test.example` is the
 * committed copy. Without it the suite runs against whatever `.env` says, and
 * `tests/setup.ts` refuses to seed - see the note there.
 *
 * `override: true` matters: `src/config.ts` calls `dotenv.config()` on `.env`,
 * and dotenv never overwrites a variable that is already set, so whatever is
 * loaded here wins.
 */
// Guard every spec after both dotenv sources load, before application imports.
loadTestEnvironment(path.resolve(__dirname, ".."));

// Test databases and mocked/minimal local storage are isolated from live
// documents. Tests that cover the fail-closed path override this to false.
process.env.PRIVATE_DOCUMENTS_ACCESS_VERIFIED = "true";

if (!process.env.BETTER_AUTH_SECRET) {
  process.env.BETTER_AUTH_SECRET =
    "ci-better-auth-secret-minimum-32-chars-long";
}
if (!process.env.BETTER_AUTH_URL) {
  process.env.BETTER_AUTH_URL = "http://localhost:5000/api/auth";
}

// Tests that call routes as a given user send `Bearer test.<payload>` (see
// helpers/test-session.ts). Those resolve here; everything else reaches the
// real Better Auth, so specs that sign in for real are unaffected.
vi.mock("../src/infrastructure/auth/better-auth", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../src/infrastructure/auth/better-auth")
    >();
  const realGetSession = actual.auth.api.getSession;
  const getSession = (async (ctx: { headers: Headers }) =>
    readTestSession(ctx.headers.get("authorization")) ??
    realGetSession(
      ctx as Parameters<typeof realGetSession>[0],
    )) as typeof realGetSession;
  return {
    ...actual,
    auth: { ...actual.auth, api: { ...actual.auth.api, getSession } },
  };
});
