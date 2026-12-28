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
    "20261228150000_retire_organizer_role_type",
    "migration.sql",
  ),
  "utf8",
);

describe("api#917 RoleType retirement migration", () => {
  it("removes organizer from account roles and retains eventCoordinator applications", async () => {
    const rows = await prisma.$queryRaw<
      { enum_name: string; label: string }[]
    >`
      SELECT t.typname AS enum_name, e.enumlabel AS label
      FROM pg_type t
      JOIN pg_enum e ON e.enumtypid = t.oid
      WHERE t.typname IN ('RoleType', 'RoleApplicationType')
      ORDER BY t.typname, e.enumsortorder
    `;
    const accountRoles = rows
      .filter((row) => row.enum_name === "RoleType")
      .map((row) => row.label);
    const applicationKinds = rows
      .filter((row) => row.enum_name === "RoleApplicationType")
      .map((row) => row.label);

    expect(accountRoles).not.toContain("organizer");
    expect(applicationKinds).toContain("eventCoordinator");
  });

  it("migrates existing holders and coordinator specializations to Provider", () => {
    expect(MIGRATION).toContain("array_append(\"roleType\", 'providerFoxer')");
    expect(MIGRATION).toContain("array_remove(\"roleType\", 'organizer')");
    expect(MIGRATION).toContain("WHEN 'organizer' THEN 'eventCoordinator'");
    expect(MIGRATION).toContain("SET \"roleType\" = 'providerFoxer'");
  });

  it("deduplicates overlapping Coordinator and Provider categories before retagging", async () => {
    const start = MIGRATION.indexOf(
      'DELETE FROM "foxer_specializations" AS retired',
    );
    const end = MIGRATION.indexOf('-- Recreate the account-role enum', start);
    const statements = MIGRATION.slice(start, end)
      .split(";")
      .map((statement) => statement.trim())
      .filter(Boolean);
    expect(statements).toHaveLength(2);

    const rows = await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`
        CREATE TEMP TABLE "foxer_specializations" (
          "userId" TEXT NOT NULL,
          "roleType" TEXT NOT NULL,
          "category" TEXT NOT NULL,
          "source" TEXT NOT NULL,
          UNIQUE ("userId", "roleType", "category")
        )
      `);
      await tx.$executeRawUnsafe(`
        INSERT INTO "foxer_specializations"
          ("userId", "roleType", "category", "source")
        VALUES
          ('u1', 'organizer', 'wedding', 'declared'),
          ('u1', 'providerFoxer', 'wedding', 'earned'),
          ('u1', 'organizer', 'corporate', 'declared')
      `);
      for (const statement of statements) {
        await tx.$executeRawUnsafe(statement);
      }
      return tx.$queryRaw<
        { roleType: string; category: string; source: string }[]
      >`
        SELECT "roleType", "category", "source"
        FROM "foxer_specializations"
        ORDER BY "category"
      `;
    });

    expect(rows).toEqual([
      { roleType: "providerFoxer", category: "corporate", source: "declared" },
      { roleType: "providerFoxer", category: "wedding", source: "earned" },
    ]);
  });
});
