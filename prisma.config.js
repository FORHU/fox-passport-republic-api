require('dotenv').config();
// Use the same host policy as runtime and seeders, including query overrides.
const { require: tsxRequire } = require('tsx/cjs/api');
const { assertLocalDatabase } = tsxRequire('./src/utils/database-safety.ts', __filename);
if (process.argv.some(arg => arg === 'migrate' || arg === 'db')) {
  assertLocalDatabase('Prisma database command');
  if (process.env.SHADOW_DATABASE_URL) {
    assertLocalDatabase('Prisma shadow database', {
      ...process.env, DATABASE_URL: process.env.SHADOW_DATABASE_URL,
    });
  }
}

module.exports = {
  // The schema is a folder, not a file: prisma/schema/*.prisma, split by domain.
  // Prisma stitches them into one schema, so relations cross files freely.
  schema: "prisma/schema",
  migrations: {
    // Must be stated explicitly. Migrations are resolved relative to the schema,
    // so pointing `schema` at prisma/schema made Prisma look for them in
    // prisma/schema/migrations and find none -- and `migrate status` then reports
    // "Database schema is up to date!" because it compared against an empty
    // history, not because anything was applied.
    path: "prisma/migrations",
    seed: "pnpm exec tsx prisma/seed.ts",
  },
  datasource: {
    url: process.env.DATABASE_URL,
    // Only needed for `migrate dev`/`migrate diff` against the migrations
    // directory — a disposable scratch database Prisma replays migrations
    // into to compute a diff. Unset is fine for `migrate deploy`/`generate`.
    shadowDatabaseUrl: process.env.SHADOW_DATABASE_URL
  },
};
