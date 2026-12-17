import "dotenv/config";
import { PrismaClient } from "@prisma/client";
import { Pool } from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { assertSchemaIsMigrated } from "./preflight";
import { assertSeedVenues } from "./seeder/event-venues";
import { withSeedMarker } from "./seeder/seed-marker";
import {
  seedUsers,
  seedVenues,
  seedInternationalVenues,
  seedAssets,
  seedServices,
  seedEvents,
  seedGlobeStressEvents,
  seedBookings,
  seedReviews,
  seedItemBookings,
  seedBadges,
  seedPassports,
  seedSpecializations,
  seedApprovedCoordinator,
  seedCancellationPolicies,
  seedPlatformFees,
  seedPartners,
  seedFeed,
  seedPromotions,
} from "./seeder";
import {
  assertLocalSeedTarget,
  assertSeedDatabaseTarget,
  seedPassword,
} from "./seeder/seed-safety";

// Local databases only, and a SEED_PASSWORD from the environment: the seed
// creates working accounts, an administrator among them (seed-safety.ts).
assertLocalSeedTarget("the seed");
seedPassword();

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const adapter = new PrismaPg(pool);
// Everything seeded is marked `isSeed` (api#524).
const prisma = withSeedMarker(new PrismaClient({ adapter }));

async function main() {
  await assertSeedDatabaseTarget(pool, "the seed");
  // Before anything is written. `assertLocalSeedTarget` above checks we are allowed
  // to write here; this checks the database can actually hold what we are about
  // to write. Both refuse rather than half-succeed.
  await assertSchemaIsMigrated(pool);

  console.log("Starting database seed...");

  // 1. Seed Users (and get them for references)
  const users = await seedUsers(prisma);

  // 2. Seed Venues
  await seedVenues(prisma, users);

  // 2b. Seed international (non-Philippines) venues for map testing
  await seedInternationalVenues(prisma, users);

  // 3. Seed Assets
  await seedAssets(prisma, users);

  // 4. Seed Services
  await seedServices(prisma, users);

  // 5. Seed Events (templates + approved events)
  await seedEvents(prisma, users);

  // Keep synthetic global listings opt-in so normal seeds stay representative.
  if (process.env.SEED_GLOBE_STRESS_EVENTS === "1") {
    const host = users.find((user) => user.email === "host@example.com");
    if (!host)
      throw new Error("host@example.com not found for globe stress seeding");
    await seedGlobeStressEvents(prisma, host.id);
  }

  // 6. Seed Bookings (pre-existing confirmed bookings for approved events)
  await seedBookings(prisma, users);

  // 7. Seed Reviews (venue + event reviews for activity feed and rating bars)
  await seedReviews(prisma, users);

  // 8. Seed Item Bookings (service + asset bookings for foxer flow testing)
  await seedItemBookings(prisma, users);

  // 9. Seed Cancellation Policies
  await seedCancellationPolicies(prisma);

  // 9b. Seed the default Event line fee rule (5%, no category)
  await seedPlatformFees(prisma);

  // 10. Seed Badges (platform-wide badge definitions)
  await seedBadges(prisma);

  // 10. Seed Passports (XP paths, stamps, and badge grants per user)
  await seedPassports(prisma, users);

  // 11. Seed Specializations (declared + earned tags per foxer)
  await seedSpecializations(prisma, users);

  // 11b. One approved Event Coordinator (api#608)
  await seedApprovedCoordinator(prisma, users);

  // 12. Seed Partners (multi-role partner user with owned venues, assets, and gear)
  await seedPartners(prisma);

  // 13. Seed Republic Foxer Feed (posts, spotlights, reviews, partner announcements)
  await seedFeed(prisma);

  // 14. Seed Promotions & Vouchers (fixed, memorable test codes)
  await seedPromotions(prisma);

  await assertSeedVenues(prisma);

  console.log("Seeding completed successfully!");
}

main()
  .catch((e) => {
    console.error("Error during seeding:", e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
