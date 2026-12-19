import "dotenv/config";
import { PrismaClient, type Prisma } from "@prisma/client";
import { Pool } from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { hashPassword } from "../../src/utils/password";
import { passwordPolicyError } from "../../src/utils/password-policy";
import { assertSeedDatabaseTarget } from "./seed-safety";
import {
  COORDINATOR_APPROVAL_SELECT,
  COORDINATOR_SPECIALTY_SELECT,
  isEventCoordinator,
} from "../../src/utils/partner-role-rules";
import {
  clearanceKeyFor,
  makeApprovedCoordinator,
  SEED_COORDINATOR_EMAIL,
} from "./coordinator.seeder";

/**
 * Repairs two test logins on a database that was seeded before they worked,
 * without running the seed again (owner decision D10, 2026-12-15):
 *
 * - `partner@example.com` was seeded with no Better Auth credential and an
 *   unverified email, so it can't sign in. It gets the credential and the
 *   verified email. Nothing else on it changes: not its roles, not its data.
 * - `coordinator@example.com` (api#608) came after the database was seeded.
 *   If it is missing it is made the way the seed makes it: an approved
 *   Event Coordinator, through `makeApprovedCoordinator`, with the same
 *   clearance requirements as anyone else.
 *
 * Never: an existing password replaced, an existing role changed, another
 * account touched, the full seed run. Running it again changes nothing.
 *
 * No password is in the code. Each account gets its own, given at run time
 * (`SEED_FIX_PARTNER_PASSWORD`, `SEED_FIX_COORDINATOR_PASSWORD`; the full
 * password policy, and never the same for both), and only a new credential
 * uses it. Set them from a prompt, not on the command line, so they stay out
 * of shell history (bash: `read -rs SEED_FIX_PARTNER_PASSWORD; export ...`).
 *
 *   pnpm seed:fix-logins                       # dry run, read-only
 *   SEED_FIX_APPLY=<database name> pnpm seed:fix-logins
 *   SEED_FIX_UPLOAD_CLEARANCE=1                # also store the synthetic
 *                                              # clearance; run again with it
 *                                              # to retry a failed upload
 *
 * A dry run reads inside a READ ONLY transaction: it cannot write. It runs only
 * against a database on this machine or one named in ALLOWED_DATABASES,
 * checked on the connection itself, not only on the URL.
 */

export const PARTNER_EMAIL = "partner@example.com";
const ACTOR = "script:fix-seed-logins";

/** Shared databases this may touch: the dev database only. */
export const ALLOWED_DATABASES = ["foxpassport_dev"];
const LOCAL_HOSTS = ["localhost", "127.0.0.1", "::1", "postgres"];

export interface Step {
  account: string;
  /** What is done, or why nothing is. */
  action: string;
  /** The rows it writes, in plain words; empty when nothing is written. */
  writes: string[];
  /** An account this run created (apply only). */
  createdUserId?: string;
}

interface Options {
  apply: boolean;
  /** Each account's own password; needed only when its credential is made. */
  passwords?: { partner?: string; coordinator?: string };
}

const PASSWORD_VARS = {
  partner: "SEED_FIX_PARTNER_PASSWORD",
  coordinator: "SEED_FIX_COORDINATOR_PASSWORD",
} as const;

const credentialOf = (db: Prisma.TransactionClient, userId: string) =>
  db.account.findFirst({
    where: { userId, providerId: "credential" },
    select: { id: true },
  });

async function createCredential(
  db: Prisma.TransactionClient,
  userId: string,
  password: string | undefined,
  variable: string,
) {
  if (!password) throw new Error(`${variable} is needed to apply this`);
  const problem = passwordPolicyError(password);
  if (problem) throw new Error(`${variable}: ${problem}`);
  await db.account.create({
    data: {
      userId,
      accountId: userId,
      providerId: "credential",
      password: await hashPassword(password),
    },
  });
}

/**
 * An existing account: a missing credential and an unverified email are
 * fixed, nothing else. Shared by both accounts.
 */
async function repairLogin(
  db: Prisma.TransactionClient,
  account: string,
  user: { id: string; isEmailVerified: boolean },
  opts: Options,
  who: keyof typeof PASSWORD_VARS,
): Promise<Step> {
  const writes: string[] = [];
  if (!(await credentialOf(db, user.id))) {
    writes.push("accounts: 1 insert (credential login)");
    if (opts.apply) {
      await createCredential(
        db,
        user.id,
        opts.passwords?.[who],
        PASSWORD_VARS[who],
      );
    }
  }
  if (!user.isEmailVerified) {
    writes.push("users: 1 update (isEmailVerified = true)");
    if (opts.apply) {
      await db.user.update({
        where: { id: user.id },
        data: { isEmailVerified: true },
      });
    }
  }
  return {
    account,
    action: writes.length ? "repair its login" : "nothing to do",
    writes,
  };
}

export async function fixSeedLogins(
  db: Prisma.TransactionClient,
  opts: Options,
): Promise<Step[]> {
  const steps: Step[] = [];

  const partner = await db.user.findUnique({
    where: { email: PARTNER_EMAIL },
    select: { id: true, isEmailVerified: true, deletedAt: true },
  });
  if (!partner) {
    steps.push({
      account: PARTNER_EMAIL,
      action: "missing: left alone (only a full seed makes it, with its data)",
      writes: [],
    });
  } else if (partner.deletedAt) {
    steps.push({
      account: PARTNER_EMAIL,
      action: "deleted account: left alone",
      writes: [],
    });
  } else {
    steps.push(await repairLogin(db, PARTNER_EMAIL, partner, opts, "partner"));
  }

  const coordinator = await db.user.findUnique({
    where: { email: SEED_COORDINATOR_EMAIL },
    select: {
      id: true,
      isEmailVerified: true,
      deletedAt: true,
      roleType: true,
      foxerSpecializations: COORDINATOR_SPECIALTY_SELECT,
      roleRequests: COORDINATOR_APPROVAL_SELECT,
    },
  });
  if (coordinator?.deletedAt) {
    steps.push({
      account: SEED_COORDINATOR_EMAIL,
      action: "deleted account: left alone",
      writes: [],
    });
  } else if (coordinator) {
    const step = await repairLogin(
      db,
      SEED_COORDINATOR_EMAIL,
      coordinator,
      opts,
      "coordinator",
    );
    if (!isEventCoordinator(coordinator)) {
      // Granting it now would change an existing account's roles.
      step.action += "; not an approved Event Coordinator: roles left alone";
    }
    steps.push(step);
  } else {
    const usernameTaken = await db.user.findFirst({
      where: { username: "foxer_coordinator" },
      select: { id: true },
    });
    steps.push({
      account: SEED_COORDINATOR_EMAIL,
      action:
        "missing: create it as the seed does (approved Event Coordinator)",
      writes: [
        "users: 1 insert (providerFoxer, isSeed, email verified)",
        "accounts: 1 insert (credential login)",
        "files: 1 insert (synthetic clearance record, private)",
        // No reviewer: nobody reviewed it. The audit record says who made it.
        "role_requests: 1 insert (approved Provider application, no reviewer)",
        "provider_foxer_applications: 1 insert (event_coordinators)",
        "foxer_specializations: 1 insert (event_coordinators)",
        "audit_logs: 1 insert (made by this script)",
      ],
    });
    if (opts.apply) {
      const password = opts.passwords?.coordinator;
      if (!password) {
        throw new Error(`${PASSWORD_VARS.coordinator} is needed to apply this`);
      }
      const user = await db.user.create({
        data: {
          email: SEED_COORDINATOR_EMAIL,
          name: "Coco Coordinator",
          username: usernameTaken ? null : "foxer_coordinator",
          systemRole: "user",
          roleType: ["providerFoxer"],
          city: "Davao City",
          state: "Davao del Sur",
          country: "Philippines",
          isEmailVerified: true,
          isSeed: true,
        },
        select: { id: true },
      });
      await createCredential(db, user.id, password, PASSWORD_VARS.coordinator);
      steps[steps.length - 1].createdUserId = user.id;
      // Only model methods are used, which a transaction client has.
      await makeApprovedCoordinator(
        db as unknown as PrismaClient,
        user.id,
        null,
      );
      await db.auditLog.create({
        data: {
          actorId: ACTOR,
          actorEmail: ACTOR,
          action: "seed.coordinator.created",
          targetId: user.id,
          targetEmail: SEED_COORDINATOR_EMAIL,
          metadata: { approval: "seeded Event Coordinator, no reviewer" },
          outcome: "allowed",
        },
      });
    }
  }
  return steps;
}

/**
 * A one-page PDF that says what it is: the coordinator's clearance is a test
 * document, never a real person's.
 */
export function syntheticClearancePdf(): Buffer {
  const text =
    "SYNTHETIC TEST DOCUMENT - not a real background clearance (coordinator@example.com)";
  const stream = `BT /F1 12 Tf 40 760 Td (${text}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(pdf.length);
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const o of offsets) pdf += `${String(o).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, "latin1");
}

class DryRun extends Error {}

/** coordinator@'s id when its synthetic clearance record exists, else null. */
async function seededClearanceOwner(url: string): Promise<string | null> {
  const prisma = new PrismaClient({
    adapter: new PrismaPg(new Pool({ connectionString: url })),
  });
  try {
    const user = await prisma.user.findUnique({
      where: { email: SEED_COORDINATOR_EMAIL },
      select: { id: true },
    });
    if (!user) return null;
    const file = await prisma.file.findFirst({
      where: { uploadedBy: user.id, storageKey: clearanceKeyFor(user.id) },
      select: { id: true },
    });
    return file ? user.id : null;
  } finally {
    await prisma.$disconnect();
  }
}

/** Where this may run: a local database, or the dev database by name. */
export function assertAllowedDatabase(url: string) {
  const parsed = new URL(url);
  // pg connects to a `host` or `hostaddr` in the query string instead.
  if (parsed.searchParams.has("host") || parsed.searchParams.has("hostaddr")) {
    throw new Error(
      "Refusing a DATABASE_URL that names its host in the query string.",
    );
  }
  const { hostname, pathname } = parsed;
  const database = pathname.replace(/^\//, "");
  if (
    !LOCAL_HOSTS.includes(hostname) &&
    !ALLOWED_DATABASES.includes(database)
  ) {
    throw new Error(
      `Refusing "${database}" at ${hostname}: only a local database or ${ALLOWED_DATABASES.join(", ")}.`,
    );
  }
  return { hostname, database };
}

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  const { hostname, database } = assertAllowedDatabase(url);
  const asked = process.env.SEED_FIX_APPLY;
  if (asked && asked !== database) {
    throw new Error(
      `SEED_FIX_APPLY is "${asked}", but DATABASE_URL is "${database}".`,
    );
  }
  const passwords = {
    partner: process.env[PASSWORD_VARS.partner] || undefined,
    coordinator: process.env[PASSWORD_VARS.coordinator] || undefined,
  };
  for (const [who, value] of Object.entries(passwords)) {
    const problem = value ? passwordPolicyError(value) : null;
    if (problem) {
      throw new Error(
        `${PASSWORD_VARS[who as keyof typeof passwords]}: ${problem}`,
      );
    }
  }
  if (passwords.partner && passwords.partner === passwords.coordinator) {
    throw new Error("Give each account its own password.");
  }
  const upload = process.env.SEED_FIX_UPLOAD_CLEARANCE === "1";
  if (asked && upload && !process.env.AWS_S3_BUCKET) {
    // Checked before anything is written, not after the commit.
    throw new Error("SEED_FIX_UPLOAD_CLEARANCE needs AWS_S3_BUCKET.");
  }
  const targetPool = new Pool({ connectionString: url });
  await assertSeedDatabaseTarget(targetPool, "seed login repair");
  await targetPool.end();
  console.log(
    `${asked ? "Applying to" : "Dry run (read-only) on"} "${database}" at ${hostname}`,
  );

  const prisma = new PrismaClient({
    adapter: new PrismaPg(new Pool({ connectionString: url })),
  });
  let steps: Step[] = [];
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
        steps = await fixSeedLogins(tx, { apply: Boolean(asked), passwords });
        if (!asked) throw new DryRun();
      },
      { maxWait: 10_000, timeout: 120_000 },
    );
  } catch (e) {
    if (!(e instanceof DryRun)) throw e;
  } finally {
    await prisma.$disconnect();
  }

  for (const s of steps) {
    console.log(`\n${s.account}: ${s.action}`);
    for (const w of s.writes)
      console.log(`  ${asked ? "wrote" : "would write"} ${w}`);
  }
  // The synthetic clearance goes under the new account's private documents,
  // where the bucket policy keeps it private, after the rows are committed.
  const coordinatorStep = steps.find(
    (s) =>
      s.account === SEED_COORDINATOR_EMAIL && s.action.startsWith("missing"),
  );
  // A retry: the coordinator exists, with this script's clearance record.
  const retryId =
    upload && !coordinatorStep ? await seededClearanceOwner(url) : null;
  if (upload && retryId) {
    console.log(
      "  coordinator@ has its clearance record: storing the file again",
    );
  }
  if ((coordinatorStep || retryId) && upload) {
    const uploadFor = coordinatorStep?.createdUserId ?? retryId;
    if (asked && uploadFor) {
      const key = clearanceKeyFor(uploadFor);
      const { uploadPrivateToS3 } = await import("../../src/utils/s3");
      await uploadPrivateToS3({
        key,
        body: syntheticClearancePdf(),
        contentType: "application/pdf",
      });
      // The key holds the account id: printed only as stored, not the path.
      console.log("  stored the synthetic clearance (private documents)");
    } else {
      console.log(
        `  would store a synthetic clearance PDF at ${clearanceKeyFor("<new id>")}`,
      );
    }
  }
  console.log(asked ? "\nApplied." : "\nDry run: nothing was written.");
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
