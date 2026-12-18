import "dotenv/config";
import { randomInt } from "node:crypto";
import { closeSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { PrismaClient, type Prisma } from "@prisma/client";
import { Pool } from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { hashPassword } from "../../src/utils/password";
import { passwordPolicyError } from "../../src/utils/password-policy";
import { assertSeedDatabaseTarget } from "./seed-safety";

/**
 * Replaces the password logins of seeded test accounts on a shared database,
 * one account at a time, without seeding again.
 *
 * A plan file names the accounts:
 *
 *   { "rotate": ["admin@example.com", ...], "disable": ["ef-02@foxers.ph", ...] }
 *
 * - rotate: the account gets its own new password (no two accounts share
 *   one), and its sessions and pending email codes end.
 * - disable: its password login is removed, and its sessions and pending
 *   email codes end. Rotating it later gives it a login again.
 *
 * Nothing else changes: not roles, not bookings, not any other data, and no
 * account outside the plan. Only seed email domains can be named. An account
 * that would leave no administrator able to sign in is refused.
 *
 * New passwords are generated here, or taken from a file you supply, and are
 * written only to a file outside this repository (`SEED_ROTATE_PASSWORDS_OUT`),
 * which you move into the team's password manager and delete. They are never
 * printed or logged.
 *
 *   SEED_ROTATE_PLAN=<plan.json> pnpm seed:rotate-logins        # dry run
 *   SEED_ROTATE_PLAN=<plan.json> SEED_ROTATE_APPLY=<database name> \
 *     SEED_ROTATE_PASSWORDS_OUT=<new file outside the repo> pnpm seed:rotate-logins
 *   SEED_ROTATE_PASSWORDS_IN=<file>   # optional: { "<email>": "<password>" }
 *
 * A dry run reads inside a READ ONLY transaction. It runs only against a
 * database on this machine or the dev database, checked on the connection
 * itself, not only on the URL.
 */

/** Seeded accounts use these domains only; anything else is refused. */
export const SEED_DOMAINS = ["example.com", "foxers.ph"];
export const ALLOWED_DATABASES = ["foxpassport_dev"];
const LOCAL_HOSTS = ["localhost", "127.0.0.1", "::1", "postgres"];
const ACTOR = "script:rotate-seed-logins";

export interface Plan {
  rotate: string[];
  disable: string[];
}

export interface Step {
  email: string;
  action: "rotate" | "disable";
  /** What it writes, in plain words. */
  writes: string[];
}

interface Options {
  apply: boolean;
  /** Passwords given by the person running it; the rest are generated. */
  supplied?: Record<string, string>;
}

/** Lowercased, de-duplicated, and every email in one list only. */
export function readPlan(raw: unknown): Plan {
  const list = (v: unknown, name: string) => {
    if (v === undefined) return [];
    if (!Array.isArray(v) || v.some((e) => typeof e !== "string")) {
      throw new Error(`The plan's "${name}" must be a list of emails`);
    }
    return [...new Set((v as string[]).map((e) => e.trim().toLowerCase()))];
  };
  const obj = (raw ?? {}) as Record<string, unknown>;
  const plan = {
    rotate: list(obj.rotate, "rotate"),
    disable: list(obj.disable, "disable"),
  };
  const both = plan.rotate.filter((e) => plan.disable.includes(e));
  if (both.length) {
    throw new Error(`In both lists: ${both.join(", ")}`);
  }
  for (const email of [...plan.rotate, ...plan.disable]) {
    const domain = email.split("@")[1];
    if (!SEED_DOMAINS.includes(domain)) {
      throw new Error(`${email} is not a seed account (${SEED_DOMAINS.join(", ")})`);
    }
  }
  if (!plan.rotate.length && !plan.disable.length) {
    throw new Error("The plan names no account");
  }
  return plan;
}

const UPPER = "ABCDEFGHJKLMNPQRSTUVWXYZ";
const LOWER = "abcdefghijkmnopqrstuvwxyz";
const DIGIT = "23456789";
const SPECIAL = "!#%+-=?@^_~";

/** 24 random characters that meet the password policy. */
export function generatePassword(): string {
  const all = UPPER + LOWER + DIGIT + SPECIAL;
  const pick = (set: string) => set[randomInt(set.length)];
  const chars = [pick(UPPER), pick(LOWER), pick(DIGIT), pick(SPECIAL)];
  while (chars.length < 24) chars.push(pick(all));
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join("");
}

/** Pending sign-up and reset codes are keyed `<type>-otp-<email>`. */
const codeIdentifiers = (email: string) => [
  `email-verification-otp-${email}`,
  `forget-password-otp-${email}`,
];

/**
 * Applies (or, in a dry run, describes) the plan. Returns the steps and, when
 * applying, the new passwords by email; the caller writes those out.
 */
export async function rotateSeedLogins(
  db: Prisma.TransactionClient,
  plan: Plan,
  opts: Options,
): Promise<{ steps: Step[]; passwords: Record<string, string> }> {
  const emails = [...plan.rotate, ...plan.disable];
  const users = await db.user.findMany({
    where: { email: { in: emails } },
    select: { id: true, email: true, systemRole: true, deletedAt: true },
  });
  const byEmail = new Map(users.map((u) => [u.email.toLowerCase(), u]));
  const missing = emails.filter((e) => !byEmail.get(e));
  if (missing.length) throw new Error(`No such account: ${missing.join(", ")}`);
  const deleted = users.filter((u) => u.deletedAt).map((u) => u.email);
  if (deleted.length) {
    throw new Error(`Deleted accounts are left alone: ${deleted.join(", ")}`);
  }

  // At least one administrator must still be able to sign in afterwards.
  const disabledIds = new Set(plan.disable.map((e) => byEmail.get(e)!.id));
  const adminsLeft = await db.user.count({
    where: {
      systemRole: "admin",
      deletedAt: null,
      id: { notIn: [...disabledIds] },
      accounts: { some: {} },
    },
  });
  const rotatedAdmins = plan.rotate.filter(
    (e) => byEmail.get(e)!.systemRole === "admin",
  ).length;
  if (adminsLeft === 0 && rotatedAdmins === 0) {
    throw new Error("Refusing: no administrator could sign in afterwards");
  }

  const supplied = opts.supplied ?? {};
  for (const [email, password] of Object.entries(supplied)) {
    if (!plan.rotate.includes(email)) {
      throw new Error(`A password was supplied for ${email}, which isn't rotated`);
    }
    const problem = passwordPolicyError(password);
    if (problem) throw new Error(`The password supplied for ${email}: ${problem}`);
  }

  const steps: Step[] = [];
  const passwords: Record<string, string> = {};
  for (const email of emails) {
    const user = byEmail.get(email)!;
    const action = plan.rotate.includes(email) ? "rotate" : "disable";
    const credential = await db.account.findFirst({
      where: { userId: user.id, providerId: "credential" },
      select: { id: true },
    });
    const sessions = await db.session.count({ where: { userId: user.id } });
    const codes = await db.verification.count({
      where: { identifier: { in: codeIdentifiers(email) } },
    });
    const writes: string[] = [];
    if (action === "rotate") {
      writes.push(
        credential
          ? "accounts: 1 update (new password, its own)"
          : "accounts: 1 insert (password login, its own password)",
      );
    } else if (credential) {
      writes.push("accounts: 1 delete (password login removed)");
    }
    if (sessions) writes.push(`sessions: ${sessions} delete (signed out)`);
    if (codes) writes.push(`verifications: ${codes} delete (pending codes)`);
    writes.push("audit_logs: 1 insert");
    steps.push({ email, action, writes });

    if (!opts.apply) continue;
    if (action === "rotate") {
      const password = supplied[email] ?? generatePassword();
      const hash = await hashPassword(password);
      if (credential) {
        await db.account.update({
          where: { id: credential.id },
          data: { password: hash },
        });
      } else {
        await db.account.create({
          data: {
            userId: user.id,
            accountId: user.id,
            providerId: "credential",
            password: hash,
          },
        });
      }
      passwords[email] = password;
    } else if (credential) {
      await db.account.delete({ where: { id: credential.id } });
    }
    await db.session.deleteMany({ where: { userId: user.id } });
    await db.verification.deleteMany({
      where: { identifier: { in: codeIdentifiers(email) } },
    });
    await db.auditLog.create({
      data: {
        actorId: ACTOR,
        actorEmail: ACTOR,
        action:
          action === "rotate" ? "auth.seedLogin.rotated" : "auth.seedLogin.removed",
        targetId: user.id,
        targetEmail: email,
        metadata: { sessionsEnded: sessions, codesEnded: codes },
        outcome: "allowed",
      },
    });
  }

  const unique = new Set(Object.values(passwords));
  if (unique.size !== Object.keys(passwords).length) {
    throw new Error("Two accounts would share a password");
  }
  return { steps, passwords };
}

/** Where this may run: a local database, or the dev database by name. */
export function assertAllowedDatabase(url: string) {
  const parsed = new URL(url);
  // pg connects to a `host` or `hostaddr` in the query string instead.
  if (parsed.searchParams.has("host") || parsed.searchParams.has("hostaddr")) {
    throw new Error("Refusing a DATABASE_URL that names its host in the query string.");
  }
  const { hostname } = parsed;
  const database = parsed.pathname.replace(/^\//, "");
  if (!LOCAL_HOSTS.includes(hostname) && !ALLOWED_DATABASES.includes(database)) {
    throw new Error(
      `Refusing "${database}" at ${hostname}: only a local database or ${ALLOWED_DATABASES.join(", ")}.`,
    );
  }
  return { hostname, database };
}

/** A path for the new passwords: outside this repository, and new. */
export function assertSafeOutputPath(path: string, repoRoot = process.cwd()) {
  const full = resolve(path);
  const rel = relative(resolve(repoRoot), full);
  // Inside means a path below the repository: not "..", not another drive.
  if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
    throw new Error("SEED_ROTATE_PASSWORDS_OUT must be outside this repository");
  }
  return full;
}

class DryRun extends Error {}

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  const { hostname, database } = assertAllowedDatabase(url);
  const planPath = process.env.SEED_ROTATE_PLAN;
  if (!planPath) throw new Error("Set SEED_ROTATE_PLAN to the plan file");
  const plan = readPlan(JSON.parse(readFileSync(planPath, "utf8")));
  const asked = process.env.SEED_ROTATE_APPLY;
  if (asked && asked !== database) {
    throw new Error(`SEED_ROTATE_APPLY is "${asked}", but DATABASE_URL is "${database}".`);
  }
  const targetPool = new Pool({ connectionString: url });
  await assertSeedDatabaseTarget(targetPool, "seed credential rotation");
  await targetPool.end();
  const outPath =
    asked && plan.rotate.length
      ? process.env.SEED_ROTATE_PASSWORDS_OUT
      : undefined;
  if (asked && plan.rotate.length && !outPath) {
    throw new Error("Set SEED_ROTATE_PASSWORDS_OUT: where the new passwords go");
  }
  const out = outPath ? assertSafeOutputPath(outPath) : undefined;
  const suppliedPath = process.env.SEED_ROTATE_PASSWORDS_IN;
  const supplied = suppliedPath
    ? Object.fromEntries(
        Object.entries(
          JSON.parse(readFileSync(suppliedPath, "utf8")) as Record<string, string>,
        ).map(([e, p]) => [e.toLowerCase(), p]),
      )
    : undefined;

  const prisma = new PrismaClient({
    adapter: new PrismaPg(new Pool({ connectionString: url })),
  });
  let steps: Step[] = [];
  let wroteFile = false;
  try {
    await prisma.$transaction(
      async (tx) => {
        if (!asked) await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");
        // The database actually connected to, not the one the URL claims.
        const [{ db }] = await tx.$queryRaw<{ db: string }[]>`
          SELECT current_database() AS db`;
        if (db !== database) {
          throw new Error(`Connected to "${db}", not "${database}"`);
        }
        console.log(
          `${asked ? "Applying to" : "Dry run (read-only) on"} "${db}" at ${hostname}`,
        );
        const result = await rotateSeedLogins(tx, plan, {
          apply: Boolean(asked),
          supplied,
        });
        steps = result.steps;
        if (!asked) throw new DryRun();
        if (out && Object.keys(result.passwords).length) {
          // Written before the commit: if it can't be written, nothing changes.
          const fd = openSync(out, "wx", 0o600);
          wroteFile = true;
          writeSync(fd, `${JSON.stringify(result.passwords, null, 2)}\n`);
          closeSync(fd);
        }
      },
      { maxWait: 10_000, timeout: 300_000 },
    );
  } catch (e) {
    if (wroteFile && out) rmSync(out, { force: true });
    if (!(e instanceof DryRun)) throw e;
  } finally {
    await prisma.$disconnect();
  }

  const count = (a: Step["action"]) => steps.filter((s) => s.action === a).length;
  for (const s of steps) {
    console.log(`\n${s.email}: ${s.action}`);
    for (const w of s.writes) console.log(`  ${asked ? "wrote" : "would write"} ${w}`);
  }
  console.log(`\n${count("rotate")} rotated, ${count("disable")} with the login removed.`);
  if (asked && out) {
    console.log(`New passwords: ${out}. Move them into the password manager, then delete the file.`);
  }
  console.log(asked ? "Applied." : "Dry run: nothing was written.");
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
