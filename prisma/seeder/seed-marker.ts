import { PrismaClient } from "@prisma/client";

/**
 * The models that carry the seed marker (api#524). Their seeded rows are
 * demo/test data: kept and shown, but never earning Tokens or stamps and
 * never moving milestones, achievements, leaderboards or analytics
 * (src/utils/seed-activity.ts).
 */
const MARKED_MODELS: ReadonlySet<string> = new Set([
  "User",
  "Venue",
  "EventTemplate",
  "Event",
  "Booking",
]);

type Row = Record<string, unknown>;
const marked = (data: unknown): Row => ({ ...(data as Row), isSeed: true });

/**
 * Wraps a seeding client so every user, venue, package (event template),
 * event and booking it creates is marked `isSeed`, upserts included, without
 * each seeder having to remember. Seeders create these at the top level; a
 * nested create would not pass through here.
 *
 * Only query hooks are added, so the client keeps the `PrismaClient` surface
 * the seeders are typed against.
 */
export function withSeedMarker(client: PrismaClient): PrismaClient {
  return client.$extends({
    name: "seed-marker",
    query: {
      $allModels: {
        async create({ model, args, query }) {
          if (MARKED_MODELS.has(model)) {
            (args as { data: unknown }).data = marked(args.data);
          }
          return query(args);
        },
        async createMany({ model, args, query }) {
          if (MARKED_MODELS.has(model)) {
            const rows = Array.isArray(args.data) ? args.data : [args.data];
            (args as { data: unknown }).data = rows.map(marked);
          }
          return query(args);
        },
        async upsert({ model, args, query }) {
          if (MARKED_MODELS.has(model)) {
            (args as { create: unknown }).create = marked(args.create);
            (args as { update: unknown }).update = marked(args.update);
          }
          return query(args);
        },
      },
    },
  }) as unknown as PrismaClient;
}
