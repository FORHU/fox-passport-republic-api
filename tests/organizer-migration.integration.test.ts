import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { prisma } from "../src/utils/prisma";

const MIGRATION = readFileSync(
  join(
    __dirname,
    "..",
    "prisma",
    "migrations",
    "20261229010000_retire_organizer_role_type",
    "migration.sql",
  ),
  "utf8",
);

/** One statement at a time: comment lines go first, they hold semicolons. */
const statements = (sql: string) =>
  sql
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n")
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);

/** The columns the migration reads, as they were before it. */
const BEFORE = `
  CREATE SCHEMA "mig917";
  SET LOCAL search_path TO "mig917";
  CREATE TYPE "RoleType" AS ENUM ('venueFoxer', 'eventFoxer', 'investor', 'organizer', 'providerFoxer');
  CREATE TABLE "users" ("id" TEXT PRIMARY KEY, "roleType" "RoleType"[] DEFAULT ARRAY[]::"RoleType"[]);
  CREATE TABLE "role_requests" ("id" TEXT PRIMARY KEY, "roleType" "RoleType" NOT NULL);
  CREATE INDEX "role_requests_role" ON "role_requests"("roleType");
  CREATE TABLE "foxer_specializations" (
    "id" TEXT PRIMARY KEY, "userId" TEXT NOT NULL REFERENCES "users"("id"),
    "roleType" "RoleType" NOT NULL, "category" TEXT NOT NULL, "source" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE ("userId", "roleType", "category"));
  CREATE TABLE "agreement_templates" ("id" TEXT PRIMARY KEY, "role" "RoleType" NOT NULL UNIQUE);
  CREATE TABLE "agreements" ("id" TEXT PRIMARY KEY, "userId" TEXT NOT NULL, "role" "RoleType" NOT NULL);
  CREATE UNIQUE INDEX "agreements_user_role" ON "agreements"("userId", "role");
  INSERT INTO "users" VALUES
    ('only', '{organizer}'), ('both', '{organizer,providerFoxer,eventFoxer}'),
    ('moved', '{providerFoxer}'), ('ctrl', '{venueFoxer}');
  INSERT INTO "role_requests" VALUES ('r1', 'organizer'), ('r2', 'investor');
  INSERT INTO "foxer_specializations" VALUES
    ('s1', 'both', 'organizer', 'wedding', 'declared'),
    ('s2', 'both', 'providerFoxer', 'wedding', 'earned'),
    ('s3', 'both', 'providerFoxer', 'event_coordinators', 'declared'),
    ('s4', 'moved', 'organizer', 'corporate', 'declared');
  INSERT INTO "agreement_templates" VALUES ('t1', 'eventFoxer');
  INSERT INTO "agreements" VALUES ('a1', 'both', 'eventFoxer')
`;

class Undo extends Error {}

/** Runs the migration in a schema of its own, then takes everything back. */
async function migrated<T>(
  read: (q: (sql: string) => Promise<any[]>) => Promise<T>,
  extra = "",
): Promise<T> {
  let result!: T;
  await prisma
    .$transaction(async (tx) => {
      for (const s of [
        ...statements(BEFORE),
        ...statements(extra),
        ...statements(MIGRATION),
      ])
        await tx.$executeRawUnsafe(s);
      result = await read((sql) => tx.$queryRawUnsafe(sql));
      throw new Undo();
    })
    .catch((err) => {
      if (!(err instanceof Undo)) throw err;
    });
  return result;
}

describe("api#917 RoleType retirement migration", () => {
  it("leaves the database without an organizer role", async () => {
    const rows = await prisma.$queryRaw<{ enum: string; label: string }[]>`
      SELECT t.typname AS enum, e.enumlabel AS label
      FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid
      WHERE t.typname IN ('RoleType', 'RoleApplicationType')`;
    const labels = (name: string) =>
      rows.filter((r) => r.enum === name).map((r) => r.label);
    expect(labels("RoleType")).not.toContain("organizer");
    expect(labels("RoleApplicationType")).toContain("eventCoordinator");
  });

  it("makes every holder a Provider with the specialty, and nobody else", async () => {
    const { users, held } = await migrated(async (q) => ({
      users: await q(
        `SELECT "id", "roleType"::TEXT[] AS roles FROM "users" ORDER BY "id"`,
      ),
      held: await q(
        `SELECT "userId" FROM "foxer_specializations" WHERE "category" = 'event_coordinators' AND "roleType" = 'providerFoxer' ORDER BY "userId"`,
      ),
    }));
    expect(users).toEqual([
      { id: "both", roles: ["providerFoxer", "eventFoxer"] },
      { id: "ctrl", roles: ["venueFoxer"] },
      { id: "moved", roles: ["providerFoxer"] },
      { id: "only", roles: ["providerFoxer"] },
    ]);
    expect(held).toEqual([{ userId: "both" }, { userId: "only" }]);
  });

  it("keeps a Coordinator's event kinds apart from Provider services", async () => {
    const kinds = await migrated((q) =>
      q(
        `SELECT "id", "roleType"::TEXT AS tag, "source" FROM "foxer_specializations" WHERE "id" LIKE 's%' ORDER BY "id"`,
      ),
    );
    expect(kinds).toEqual([
      { id: "s1", tag: "eventCoordinator", source: "declared" },
      { id: "s2", tag: "providerFoxer", source: "earned" },
      { id: "s3", tag: "providerFoxer", source: "declared" },
      { id: "s4", tag: "eventCoordinator", source: "declared" },
    ]);
  });

  it("keeps applications and agreements", async () => {
    const { requests, agreements, templates } = await migrated(async (q) => ({
      requests: await q(
        `SELECT "id", "roleType"::TEXT AS role FROM "role_requests" ORDER BY "id"`,
      ),
      agreements: await q(
        `SELECT "id", "role"::TEXT AS role FROM "agreements"`,
      ),
      templates: await q(
        `SELECT "id", "role"::TEXT AS role FROM "agreement_templates"`,
      ),
    }));
    expect(requests).toEqual([
      { id: "r1", role: "eventCoordinator" },
      { id: "r2", role: "investor" },
    ]);
    expect(agreements).toEqual([{ id: "a1", role: "eventFoxer" }]);
    expect(templates).toEqual([{ id: "t1", role: "eventFoxer" }]);
  });

  it("stops, changing nothing, on an agreement for the retired role", async () => {
    await expect(
      migrated(
        async () => null,
        `INSERT INTO "agreements" VALUES ('a2', 'only', 'organizer')`,
      ),
    ).rejects.toThrow(/organizer/);
  });
});
