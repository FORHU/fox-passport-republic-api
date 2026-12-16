import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "../src/utils/prisma";
import {
  assertAllowedDatabase,
  fixSeedLogins,
  PARTNER_EMAIL,
  syntheticClearancePdf,
} from "../prisma/seeder/fix-seed-logins";
import { SEED_COORDINATOR_EMAIL } from "../prisma/seeder/coordinator.seeder";
import {
  COORDINATOR_APPROVAL_SELECT,
  COORDINATOR_SPECIALTY_SELECT,
  isEventCoordinator,
} from "../src/utils/partner-role-rules";

/**
 * D10 (owner, 2026-12-15): the targeted seed-login repair. partner@ gets its
 * missing credential and verified email and nothing else; coordinator@ is
 * made, when missing, as the seed makes it. Nothing existing is overwritten,
 * and running it twice changes nothing.
 */
describe("fixSeedLogins (D10)", () => {
  const PASSWORDS = {
    partner: "Partner-Test-2026!",
    coordinator: "Coordinator-Test-2026!",
  };
  const ROLES = ["venueFoxer", "eventFoxer", "providerFoxer"];
  let partnerId = "";
  let otherId = "";

  const cleanup = async () => {
    const users = await prisma.user.findMany({
      where: { email: { in: [PARTNER_EMAIL, SEED_COORDINATOR_EMAIL] } },
      select: { id: true },
    });
    const ids = users.map((u) => u.id);
    await prisma.foxerSpecialization.deleteMany({
      where: { userId: { in: ids } },
    });
    const requests = await prisma.roleRequest.findMany({
      where: { userId: { in: ids } },
      select: { id: true },
    });
    await prisma.providerFoxerApplication.deleteMany({
      where: { requestId: { in: requests.map((r) => r.id) } },
    });
    await prisma.roleRequest.deleteMany({ where: { userId: { in: ids } } });
    await prisma.file.deleteMany({ where: { uploadedBy: { in: ids } } });
    await prisma.auditLog.deleteMany({ where: { targetId: { in: ids } } });
    await prisma.account.deleteMany({ where: { userId: { in: ids } } });
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
  };

  const tx = <T>(fn: (db: typeof prisma) => Promise<T>) =>
    prisma.$transaction((db) => fn(db as unknown as typeof prisma));

  beforeAll(async () => {
    await cleanup();
    // partner@ as the old seed left it: no credential, email unverified.
    partnerId = (
      await prisma.user.create({
        data: {
          email: PARTNER_EMAIL,
          name: "Fox Partner",
          password: "old-users-column",
          roleType: ROLES as never,
          isEmailVerified: false,
        },
      })
    ).id;
    // Someone else, with a login of their own that must not move.
    otherId = (
      await prisma.user.create({
        data: {
          email: `d10_other_${Date.now()}@test.com`,
          name: "Other",
          isEmailVerified: true,
        },
      })
    ).id;
    await prisma.account.create({
      data: {
        userId: otherId,
        accountId: otherId,
        providerId: "credential",
        password: "other-hash",
      },
    });
  });

  afterAll(async () => {
    await cleanup();
    await prisma.account.deleteMany({ where: { userId: otherId } });
    await prisma.user.deleteMany({ where: { id: otherId } });
  });

  it("plans the repair in a dry run and writes nothing", async () => {
    const steps = await tx(async (db) => {
      await db.$executeRawUnsafe("SET TRANSACTION READ ONLY");
      return fixSeedLogins(db, { apply: false });
    });
    expect(steps).toEqual([
      {
        account: PARTNER_EMAIL,
        action: "repair its login",
        writes: [
          "accounts: 1 insert (credential login)",
          "users: 1 update (isEmailVerified = true)",
        ],
      },
      expect.objectContaining({
        account: SEED_COORDINATOR_EMAIL,
        action: expect.stringMatching(/^missing: create it/),
      }),
    ]);
    expect(await prisma.account.count({ where: { userId: partnerId } })).toBe(
      0,
    );
    expect(
      await prisma.user.count({ where: { email: SEED_COORDINATOR_EMAIL } }),
    ).toBe(0);
  });

  it("needs the run-time password to apply", async () => {
    await expect(
      tx((db) => fixSeedLogins(db, { apply: true })),
    ).rejects.toThrow(/SEED_FIX_PARTNER_PASSWORD/);
    expect(await prisma.account.count({ where: { userId: partnerId } })).toBe(
      0,
    );
  });

  it("repairs partner@ and makes coordinator@, touching nothing else", async () => {
    const otherBefore = await prisma.account.findFirstOrThrow({
      where: { userId: otherId },
    });
    await tx((db) => fixSeedLogins(db, { apply: true, passwords: PASSWORDS }));

    const partner = await prisma.user.findUniqueOrThrow({
      where: { id: partnerId },
      select: { isEmailVerified: true, roleType: true, password: true },
    });
    expect(partner.isEmailVerified).toBe(true);
    expect(partner.roleType).toEqual(ROLES);
    expect(partner.password).toBe("old-users-column");
    const credential = await prisma.account.findFirstOrThrow({
      where: { userId: partnerId, providerId: "credential" },
    });
    expect(credential.password).toBeTruthy();
    expect(credential.password).not.toContain(PASSWORDS.partner);

    const coordinator = await prisma.user.findUniqueOrThrow({
      where: { email: SEED_COORDINATOR_EMAIL },
      select: {
        id: true,
        isSeed: true,
        isEmailVerified: true,
        roleType: true,
        foxerSpecializations: COORDINATOR_SPECIALTY_SELECT,
        roleRequests: COORDINATOR_APPROVAL_SELECT,
      },
    });
    expect(coordinator.isSeed).toBe(true);
    expect(coordinator.isEmailVerified).toBe(true);
    // The same rule as any applicant: specialty plus an approved clearance.
    expect(isEventCoordinator(coordinator)).toBe(true);
    // Nobody reviewed it, so no reviewer is named; the audit record says who made it.
    const approval = await prisma.roleRequest.findFirstOrThrow({
      where: { userId: coordinator.id, roleType: "providerFoxer" },
      select: { reviewedBy: true, status: true },
    });
    expect(approval).toEqual({ reviewedBy: null, status: "approved" });
    expect(
      await prisma.auditLog.count({
        where: { targetId: coordinator.id, action: "seed.coordinator.created" },
      }),
    ).toBe(1);
    // Its clearance sits with its private documents, as an upload would.
    const clearance = await prisma.file.findFirstOrThrow({
      where: { uploadedBy: coordinator.id },
    });
    expect(clearance.isPrivate).toBe(true);
    expect(clearance.storageKey).toBe(
      `users/${coordinator.id}/private/seed-background-clearance.pdf`,
    );

    expect(
      await prisma.account.findFirstOrThrow({ where: { userId: otherId } }),
    ).toEqual(otherBefore);
  });

  it("changes nothing when run again, and keeps existing passwords", async () => {
    const before = await prisma.account.findMany({
      where: {
        user: { email: { in: [PARTNER_EMAIL, SEED_COORDINATOR_EMAIL] } },
      },
      orderBy: { id: "asc" },
    });
    const steps = await tx((db) =>
      fixSeedLogins(db, {
        apply: true,
        passwords: {
          partner: "Other-Pass-2026!",
          coordinator: "Other-Pass-2027!",
        },
      }),
    );
    expect(steps.map((s) => s.writes)).toEqual([[], []]);
    expect(steps.map((s) => s.action)).toEqual([
      "nothing to do",
      "nothing to do",
    ]);
    expect(
      await prisma.account.findMany({
        where: {
          user: { email: { in: [PARTNER_EMAIL, SEED_COORDINATOR_EMAIL] } },
        },
        orderBy: { id: "asc" },
      }),
    ).toEqual(before);
  });

  it("runs only against a local database or the dev database", () => {
    expect(() =>
      assertAllowedDatabase("postgresql://u:p@127.0.0.1:5432/anything"),
    ).not.toThrow();
    expect(() =>
      assertAllowedDatabase("postgresql://u:p@13.0.0.1:5432/foxpassport_dev"),
    ).not.toThrow();
    expect(() =>
      assertAllowedDatabase("postgresql://u:p@13.0.0.1:5432/foxpassport_prod"),
    ).toThrow(/Refusing/);
    // pg would connect to the host in the query string instead.
    expect(() =>
      assertAllowedDatabase(
        "postgresql://u:p@localhost:5432/x?host=db.example.net",
      ),
    ).toThrow(/query string/);
  });

  it("makes a clearance that says it is synthetic", () => {
    const pdf = syntheticClearancePdf().toString("latin1");
    expect(pdf.startsWith("%PDF-1.4")).toBe(true);
    expect(pdf).toContain("SYNTHETIC TEST DOCUMENT");
    expect(pdf.trimEnd().endsWith("%%EOF")).toBe(true);
  });
});
