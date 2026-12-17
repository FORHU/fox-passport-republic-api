import "dotenv/config";
import { Prisma, PrismaClient } from "@prisma/client";
import { Pool } from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { assertSeedDatabaseTarget } from "./seed-safety";

/**
 * Marks the seeded accounts already in a database as `isSeed` (api#524).
 *
 * The seeders now mark every account they create; accounts seeded before that
 * carry no marker. On foxpassport_dev (2026-11-26) they were recognisable only
 * by email: `@foxers.ph` and `@example.com`. A real person could still sign
 * up with one of those, so nothing is marked on the email alone:
 *
 * - An account with activity made in the app (a booking whose id is not a
 *   `seed-` one) is listed and left alone, unless a person checked it and
 *   names it in SEED_USERS_INCLUDE.
 * - Any account a person says is real is named in SEED_USERS_SKIP.
 *
 *   pnpm seed:mark-users                                       # dry run
 *   SEED_USERS_APPLY=<database name> pnpm seed:mark-users      # writes
 *   SEED_USERS_SKIP=a@foxers.ph,b@example.com                  # never mark
 *   SEED_USERS_INCLUDE=c@foxers.ph                             # mark, checked
 *
 * Nothing is deleted. A dry run does the work in a transaction and rolls it
 * back. Marking is undone with `UPDATE users SET "isSeed" = false WHERE ...`.
 */
class DryRun extends Error {}

export const SEED_EMAIL_DOMAINS = ["@foxers.ph", "@example.com"] as const;

const emailList = (value: string | undefined) =>
  new Set(
    (value ?? "")
      .split(",")
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean),
  );

export interface SeedUserCandidate {
  id: string;
  email: string;
  createdAt: Date;
  /** Bookings made in the app, not by a seeder (id not `seed-`). */
  appBookings: number;
}

/** Accounts not yet marked whose email has a seeded domain. */
export async function findCandidates(
  db: Prisma.TransactionClient,
): Promise<SeedUserCandidate[]> {
  const users = await db.user.findMany({
    where: {
      isSeed: false,
      OR: SEED_EMAIL_DOMAINS.map((d) => ({
        email: { endsWith: d, mode: "insensitive" as const },
      })),
    },
    select: {
      id: true,
      email: true,
      createdAt: true,
      _count: {
        select: {
          bookings: { where: { NOT: { id: { startsWith: "seed-" } } } },
        },
      },
    },
    orderBy: { email: "asc" },
  });
  return users.map((u) => ({
    id: u.id,
    email: u.email,
    createdAt: u.createdAt,
    appBookings: u._count.bookings,
  }));
}

/**
 * Which candidates to mark: none a person skipped; one with app activity only
 * when a person checked it and included it.
 */
export function choose(
  candidates: SeedUserCandidate[],
  { skip, include }: { skip: Set<string>; include: Set<string> },
) {
  const mark: SeedUserCandidate[] = [];
  const leftAlone: { email: string; why: string }[] = [];
  for (const c of candidates) {
    const email = c.email.toLowerCase();
    if (skip.has(email)) {
      leftAlone.push({ email: c.email, why: "named in SEED_USERS_SKIP" });
    } else if (c.appBookings > 0 && !include.has(email)) {
      leftAlone.push({
        email: c.email,
        why: `${c.appBookings} booking(s) made in the app: check it, then name it in SEED_USERS_INCLUDE or SEED_USERS_SKIP`,
      });
    } else {
      mark.push(c);
    }
  }
  return { mark, leftAlone };
}

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  const { hostname, pathname } = new URL(url);
  const database = pathname.replace(/^\//, "");
  const asked = process.env.SEED_USERS_APPLY;
  if (asked && asked !== database) {
    throw new Error(
      `SEED_USERS_APPLY is "${asked}", but DATABASE_URL is "${database}".`,
    );
  }
  const pool = new Pool({ connectionString: url });
  await assertSeedDatabaseTarget(pool, "mark seed users");
  console.log(
    `${asked ? "Applying to" : "Dry run on"} "${database}" at ${hostname}`,
  );

  const prisma = new PrismaClient({
    adapter: new PrismaPg(pool),
  });
  try {
    await prisma.$transaction(
      async (tx) => {
        const candidates = await findCandidates(tx);
        const { mark, leftAlone } = choose(candidates, {
          skip: emailList(process.env.SEED_USERS_SKIP),
          include: emailList(process.env.SEED_USERS_INCLUDE),
        });
        const result = await tx.user.updateMany({
          where: { id: { in: mark.map((c) => c.id) }, isSeed: false },
          data: { isSeed: true },
        });
        console.log(
          `${candidates.length} unmarked account(s) with a seeded email domain; ${result.count} marked.`,
        );
        if (mark.length > 0) {
          console.table(
            mark.map((c) => ({
              email: c.email,
              created: c.createdAt.toISOString().slice(0, 10),
            })),
          );
        }
        if (leftAlone.length > 0) {
          console.log("Left alone:");
          console.table(leftAlone);
        }
        if (!asked) throw new DryRun();
      },
      { maxWait: 10_000, timeout: 120_000 },
    );
    console.log("Applied.");
  } catch (e) {
    if (!(e instanceof DryRun)) throw e;
    console.log("Dry run: rolled back, nothing was written.");
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
