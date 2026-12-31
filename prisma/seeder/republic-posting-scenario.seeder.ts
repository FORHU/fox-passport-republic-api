import "dotenv/config";
import { FeedTab, PostType, PrismaClient } from "@prisma/client";
import { Pool } from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { hashPassword } from "../../src/utils/password";
import { assertSchemaIsMigrated } from "../preflight";
import { withSeedMarker } from "./seed-marker";
import {
  assertNotProductionSeed,
  assertSeedDatabaseTarget,
  seedPassword,
} from "./seed-safety";

/**
 * Who can post on Republic, and with how much (api#644, then api#882).
 *
 * - Cora (Citizen) has two posts, which she can edit or delete. She can post
 *   and repost, with up to 4 photos or one video in a post.
 * - Vince (Venue), Paula (Provider), Erin (Event) and Pia (Partner) are
 *   Foxers: each can post up to 10 photos or videos, and repost. Each has a
 *   post for Cora to react to, comment on and repost.
 *
 * Standalone and additive: it never touches the main seed's data, and running
 * it again resets these accounts' posts.
 *
 *   pnpm seed:republic
 *
 * Every account's password is the SEED_PASSWORD environment variable, like the main seed.
 */

const DOMAIN = "example.com";
const TAG = "(Republic Test)";

// Same rule as prisma/seed.ts: these are real logins with a password committed
// to the repository, so only ever write them to a local database.
const LOCAL_DB_HOSTS = new Set([
  "localhost",
  "127.0.0.1",
  "::1",
  "postgres",
  "local_postgres",
]);

function assertSafeToSeed() {
  assertNotProductionSeed("republic posting scenario");
  if (process.env.ALLOW_SEED === "1") return;
  const url = process.env.DATABASE_URL;
  const env = process.env.NODE_ENV ?? "development";
  let host = "";
  try {
    host = new URL(url ?? "").hostname;
  } catch {
    // falls through to the refusal below
  }
  if (
    !url ||
    (env !== "development" && env !== "test") ||
    !LOCAL_DB_HOSTS.has(host)
  ) {
    console.error(
      "\n❌ Refusing to seed the Republic posting scenario: DATABASE_URL must be a " +
        "local database and NODE_ENV development or test.\n" +
        "   If you really mean it: ALLOW_SEED=1 pnpm seed:republic\n",
    );
    process.exit(1);
  }
}

assertSafeToSeed();

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const prisma = withSeedMarker(
  new PrismaClient({ adapter: new PrismaPg(pool) }),
);

const CAST = {
  cora: { name: "Cora Citizen", roleType: [] },
  vince: { name: "Vince Venue", roleType: ["venueFoxer"] },
  paula: { name: "Paula Provider", roleType: ["providerFoxer"] },
  erin: { name: "Erin Eventfoxer", roleType: ["eventFoxer"] },
  pia: { name: "Pia Partner", roleType: ["investor", "providerFoxer"] },
} as const;

type CastKey = keyof typeof CAST;
const emailOf = (key: CastKey) => `republic.${key}@${DOMAIN}`;

async function seedCast() {
  const password = await hashPassword(seedPassword());
  const ids = {} as Record<CastKey, string>;
  for (const key of Object.keys(CAST) as CastKey[]) {
    const { name, roleType } = CAST[key];
    const user = await prisma.user.upsert({
      where: { email: emailOf(key) },
      update: {
        name,
        roleType: [...roleType],
        password,
        isEmailVerified: true,
      },
      create: {
        email: emailOf(key),
        username: `republic_test_${key}`,
        name,
        password,
        roleType: [...roleType],
        isEmailVerified: true,
        city: "Davao City",
        country: "Philippines",
      },
      select: { id: true },
    });
    // Login goes through Better Auth, which reads the password from the
    // credential Account, not from the User row.
    const account = await prisma.account.findFirst({
      where: { userId: user.id, providerId: "credential" },
      select: { id: true },
    });
    if (account) {
      await prisma.account.update({
        where: { id: account.id },
        data: { password },
      });
    } else {
      await prisma.account.create({
        data: {
          userId: user.id,
          accountId: user.id,
          providerId: "credential",
          password,
        },
      });
    }
    ids[key] = user.id;
  }
  return ids;
}

const POSTS: { by: CastKey; content: string }[] = [
  { by: "cora", content: "Had a great night at the harbour." },
  { by: "cora", content: "Any good places for a small birthday?" },
  { by: "vince", content: "Our rooftop is open for December bookings." },
  { by: "paula", content: "New sound system ready to hire." },
  { by: "erin", content: "Planning a beach party? Ask me." },
  { by: "pia", content: "Looking for venues to partner with." },
];

async function main() {
  await assertSeedDatabaseTarget(pool, "republic posting scenario");
  // Stops here, before anything is written, without a SEED_PASSWORD.
  seedPassword();
  await assertSchemaIsMigrated(pool);
  console.log("Seeding the Republic posting scenario…");

  const u = await seedCast();
  await prisma.post.deleteMany({
    where: { authorId: { in: Object.values(u) } },
  });
  for (const { by, content } of POSTS) {
    await prisma.post.create({
      data: {
        authorId: u[by],
        type: PostType.citizen_experience,
        tab: FeedTab.community,
        content: `${content} ${TAG}`,
      },
    });
  }

  console.log(
    `Done. Password for every account: SEED_PASSWORD (from your environment)`,
  );
  for (const key of Object.keys(CAST) as CastKey[]) {
    console.log(`  ${emailOf(key).padEnd(32)} ${CAST[key].name}`);
  }
}

main()
  .catch((e) => {
    console.error("Republic posting scenario failed:", e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
    await pool.end();
  });
