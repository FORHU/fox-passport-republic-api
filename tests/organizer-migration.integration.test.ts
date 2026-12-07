import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { RoleType } from "@prisma/client";
import { prisma } from "../src/utils/prisma";

/**
 * api#614: the migration that ends the legacy `organizer` role, run against
 * the test database twice. Every holder becomes a Provider with the
 * event_coordinators specialty and loses `organizer`; applications and the
 * event kinds a Coordinator takes are kept; nobody else changes.
 */

const SQL = readFileSync(
  join(
    __dirname,
    "..",
    "prisma",
    "migrations",
    "20261204120000_organizer_to_provider",
    "migration.sql",
  ),
  "utf8",
);

/** One statement at a time, as the comments and statements are written. */
const runMigration = async () => {
  const statements = SQL.split(/;\s*(?:\r?\n|$)/)
    .map((s) =>
      s
        .split(/\r?\n/)
        .filter((line) => !line.trim().startsWith("--"))
        .join("\n")
        .trim(),
    )
    .filter(Boolean);
  for (const s of statements) await prisma.$executeRawUnsafe(s);
};

describe("the organizer migration", () => {
  const run = Math.random().toString(36).slice(2, 8);
  const ids = {
    onlyOrganizer: "",
    withProvider: "",
    withKinds: "",
    control: "",
  };

  const makeUser = async (name: string, roleType: RoleType[]) =>
    (
      await prisma.user.create({
        data: {
          email: `om-${name}-${run}@test.com`,
          username: `om_${name}_${run}`,
          password: "pw",
          name,
          isEmailVerified: true,
          roleType,
        },
      })
    ).id;

  const specialties = (userId: string) =>
    prisma.foxerSpecialization.findMany({
      where: { userId },
      select: { roleType: true, category: true, source: true },
      orderBy: [{ roleType: "asc" }, { category: "asc" }],
    });

  const roles = async (userId: string) =>
    (await prisma.user.findUniqueOrThrow({ where: { id: userId } })).roleType;

  beforeAll(async () => {
    // Held only the old role (before api#527's first migration).
    ids.onlyOrganizer = await makeUser("only", [RoleType.organizer]);
    // Moved by api#527's migration: Provider + specialty, still organizer.
    ids.withProvider = await makeUser("prov", [
      RoleType.organizer,
      RoleType.providerFoxer,
    ]);
    await prisma.foxerSpecialization.create({
      data: {
        userId: ids.withProvider,
        roleType: RoleType.providerFoxer,
        category: "event_coordinators",
        source: "declared",
      },
    });
    // Approved through the old application: event kinds under organizer.
    ids.withKinds = await makeUser("kinds", [
      RoleType.organizer,
      RoleType.eventFoxer,
    ]);
    await prisma.foxerSpecialization.createMany({
      data: [
        {
          userId: ids.withKinds,
          roleType: RoleType.organizer,
          category: "wedding",
          source: "declared",
        },
        {
          userId: ids.withKinds,
          roleType: RoleType.organizer,
          category: "indoor",
          source: "declared",
        },
      ],
    });
    await prisma.roleRequest.create({
      data: {
        userId: ids.withKinds,
        roleType: RoleType.organizer,
        status: "approved",
      },
    });
    // A Provider who never held organizer: untouched.
    ids.control = await makeUser("ctrl", [RoleType.providerFoxer]);
    await prisma.foxerSpecialization.create({
      data: {
        userId: ids.control,
        roleType: RoleType.providerFoxer,
        category: "catering",
        source: "earned",
      },
    });

    await runMigration();
  });

  afterAll(async () => {
    const userIds = Object.values(ids).filter(Boolean);
    await prisma.foxerSpecialization.deleteMany({
      where: { userId: { in: userIds } },
    });
    await prisma.roleRequest.deleteMany({ where: { userId: { in: userIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  });

  it("makes every holder a Provider and removes organizer", async () => {
    for (const id of [ids.onlyOrganizer, ids.withProvider, ids.withKinds]) {
      const held = await roles(id);
      expect(held).toContain(RoleType.providerFoxer);
      expect(held).not.toContain(RoleType.organizer);
    }
  });

  it("keeps the other roles they held", async () => {
    expect(await roles(ids.withKinds)).toContain(RoleType.eventFoxer);
  });

  it("gives each one the event_coordinators specialty, once", async () => {
    for (const id of [ids.onlyOrganizer, ids.withProvider, ids.withKinds]) {
      const rows = (await specialties(id)).filter(
        (s) => s.category === "event_coordinators",
      );
      expect(rows).toEqual([
        {
          roleType: RoleType.providerFoxer,
          category: "event_coordinators",
          source: "declared",
        },
      ]);
    }
  });

  it("keeps the event kinds a Coordinator takes, under their tag", async () => {
    const kinds = (await specialties(ids.withKinds)).filter(
      (s) => s.roleType === RoleType.organizer,
    );
    expect(kinds.map((s) => s.category)).toEqual(["indoor", "wedding"]);
  });

  it("keeps their applications", async () => {
    expect(
      await prisma.roleRequest.count({ where: { userId: ids.withKinds } }),
    ).toBe(1);
  });

  it("leaves someone who never held organizer as they were", async () => {
    expect(await roles(ids.control)).toEqual([RoleType.providerFoxer]);
    expect(await specialties(ids.control)).toEqual([
      {
        roleType: RoleType.providerFoxer,
        category: "catering",
        source: "earned",
      },
    ]);
  });

  it("changes nothing when run again", async () => {
    const snapshot = async () =>
      Promise.all(
        Object.values(ids).map(async (id) => ({
          roles: await roles(id),
          specialties: await specialties(id),
        })),
      );
    const before = await snapshot();
    await runMigration();
    expect(await snapshot()).toEqual(before);
  });
});
