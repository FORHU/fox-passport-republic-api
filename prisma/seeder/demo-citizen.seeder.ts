import "dotenv/config";
import { PrismaClient } from "@prisma/client";
import { Pool } from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { withSeedMarker } from "./seed-marker";
import {
  assertLocalSeedTarget,
  assertNotProductionSeed,
  assertSeedDatabaseTarget,
} from "./seed-safety";
import { seedDemoCitizen } from "./demo-citizen-data";

/**
 * Makes one citizen account look lived in for a demo (api#892): people they
 * follow, saved venues and Foxers, saved places, chats with a few Foxers and
 * reviews on venues from other people. Run `pnpm seed` first, since it uses
 * the seeded Foxers and venues. Standalone and additive; running it again puts
 * its rows back to how they started.
 *
 *   pnpm seed:demo
 *   SEED_DEMO_EMAIL=you@example.com pnpm seed:demo
 */

assertNotProductionSeed("demo citizen seeder");
assertLocalSeedTarget("the demo citizen seeder");

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const prisma = withSeedMarker(
  new PrismaClient({ adapter: new PrismaPg(pool) }),
);

async function main() {
  await assertSeedDatabaseTarget(pool, "demo citizen seeder");
  const email = (process.env.SEED_DEMO_EMAIL ?? "user@example.com").trim();
  const done = await seedDemoCitizen(prisma, { email });
  console.log(
    `\n✅ ${email}: follows ${done.follows} Foxers (${done.followers} follow them), ` +
      `${done.favorites} saved, ${done.places} places, ${done.chats} chats, ` +
      `${done.reviews} venue reviews from other people.\n`,
  );
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
    await pool.end();
  });
