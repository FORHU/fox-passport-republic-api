import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "../src/utils/prisma";
import { verifyPassword } from "../src/utils/password";
import { passwordPolicyError } from "../src/utils/password-policy";
import {
  assertAllowedDatabase,
  assertSafeOutputPath,
  generatePassword,
  readPlan,
  rotateSeedLogins,
} from "../prisma/seeder/rotate-seed-logins";

/**
 * Seed-login remediation: each rotated account gets its own password and
 * every login it had ends; a disabled one loses its password login; nothing
 * else about either account changes, and no other account is touched.
 */
describe("rotateSeedLogins", () => {
  const ROTATE = "rotate-me.rsl@example.com";
  const ROTATE_NO_LOGIN = "rotate-nologin.rsl@example.com";
  const DISABLE = "disable-me.rsl@foxers.ph";
  const ADMIN = "admin.rsl@example.com";
  const OTHER = "untouched.rsl@example.com";
  const ALL = [ROTATE, ROTATE_NO_LOGIN, DISABLE, ADMIN, OTHER];
  const OLD_HASH = "$2a$12$abcdefghijklmnopqrstuuJ0pY0bY9a3Yb0xGx0o0b0b0b0b0b0b0";
  const ids: Record<string, string> = {};

  const cleanup = async () => {
    const users = await prisma.user.findMany({
      where: { email: { in: ALL } },
      select: { id: true },
    });
    const userIds = users.map((u) => u.id);
    await prisma.auditLog.deleteMany({ where: { targetId: { in: userIds } } });
    await prisma.verification.deleteMany({
      where: { identifier: { contains: ".rsl@" } },
    });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  };

  const tx = <T>(fn: (db: typeof prisma) => Promise<T>) =>
    prisma.$transaction((db) => fn(db as unknown as typeof prisma), {
      timeout: 60_000,
    });

  beforeAll(async () => {
    await cleanup();
    for (const email of ALL) {
      const user = await prisma.user.create({
        data: {
          email,
          name: email,
          isEmailVerified: true,
          isSeed: true,
          systemRole: email === ADMIN ? "admin" : "user",
          roleType: email === ROTATE ? ["eventFoxer"] : [],
        },
        select: { id: true },
      });
      ids[email] = user.id;
      if (email !== ROTATE_NO_LOGIN) {
        await prisma.account.create({
          data: {
            userId: user.id,
            accountId: user.id,
            providerId: "credential",
            password: OLD_HASH,
          },
        });
      }
      await prisma.session.create({
        data: {
          userId: user.id,
          token: `rsl-${email}`,
          expiresAt: new Date(Date.now() + 86_400_000),
        },
      });
    }
    await prisma.verification.create({
      data: {
        identifier: `forget-password-otp-${DISABLE}`,
        value: "123456:0",
        expiresAt: new Date(Date.now() + 300_000),
      },
    });
  });

  afterAll(cleanup);

  it("only describes the plan on a dry run, and writes nothing", async () => {
    const plan = readPlan({ rotate: [ROTATE], disable: [DISABLE] });
    const { steps, passwords } = await tx((db) =>
      rotateSeedLogins(db, plan, { apply: false }),
    );
    expect(passwords).toEqual({});
    expect(steps.map((s) => [s.email, s.action])).toEqual([
      [ROTATE, "rotate"],
      [DISABLE, "disable"],
    ]);
    expect(steps[1].writes).toContain(
      "accounts: 1 delete (password login removed)",
    );
    expect(steps[1].writes).toContain(
      "verifications: 1 delete (pending codes)",
    );
    expect(await prisma.session.count({ where: { userId: ids[ROTATE] } })).toBe(1);
    const cred = await prisma.account.findFirst({
      where: { userId: ids[ROTATE], providerId: "credential" },
    });
    expect(cred?.password).toBe(OLD_HASH);
  });

  it("gives each rotated account its own password, signs it out, and removes the disabled login", async () => {
    const plan = readPlan({
      rotate: [ROTATE, ROTATE_NO_LOGIN],
      disable: [DISABLE],
    });
    const { passwords } = await tx((db) =>
      rotateSeedLogins(db, plan, { apply: true }),
    );

    expect(Object.keys(passwords).sort()).toEqual([ROTATE, ROTATE_NO_LOGIN].sort());
    expect(passwords[ROTATE]).not.toBe(passwords[ROTATE_NO_LOGIN]);
    for (const email of [ROTATE, ROTATE_NO_LOGIN]) {
      expect(passwordPolicyError(passwords[email])).toBeNull();
      const cred = await prisma.account.findFirst({
        where: { userId: ids[email], providerId: "credential" },
      });
      expect(cred?.password).not.toBe(OLD_HASH);
      expect(await verifyPassword(passwords[email], cred!.password!)).toBe(true);
      expect(await prisma.session.count({ where: { userId: ids[email] } })).toBe(0);
    }

    expect(
      await prisma.account.count({ where: { userId: ids[DISABLE] } }),
    ).toBe(0);
    expect(await prisma.session.count({ where: { userId: ids[DISABLE] } })).toBe(0);
    expect(
      await prisma.verification.count({
        where: { identifier: `forget-password-otp-${DISABLE}` },
      }),
    ).toBe(0);

    // The account itself is unchanged.
    const rotated = await prisma.user.findUnique({
      where: { id: ids[ROTATE] },
      select: { systemRole: true, roleType: true, deletedAt: true },
    });
    expect(rotated).toEqual({
      systemRole: "user",
      roleType: ["eventFoxer"],
      deletedAt: null,
    });

    // Accounts outside the plan keep their login and sessions.
    for (const email of [OTHER, ADMIN]) {
      const cred = await prisma.account.findFirst({
        where: { userId: ids[email], providerId: "credential" },
      });
      expect(cred?.password).toBe(OLD_HASH);
      expect(await prisma.session.count({ where: { userId: ids[email] } })).toBe(1);
    }

    const audit = await prisma.auditLog.findMany({
      where: { targetId: { in: [ids[ROTATE], ids[DISABLE]] } },
      select: { action: true, targetEmail: true, outcome: true },
      orderBy: { action: "asc" },
    });
    expect(audit).toEqual([
      { action: "auth.seedLogin.removed", targetEmail: DISABLE, outcome: "allowed" },
      { action: "auth.seedLogin.rotated", targetEmail: ROTATE, outcome: "allowed" },
    ]);
  });

  it("uses a supplied password, after checking it against the policy", async () => {
    const plan = readPlan({ rotate: [ROTATE] });
    await expect(
      tx((db) =>
        rotateSeedLogins(db, plan, { apply: true, supplied: { [ROTATE]: "short" } }),
      ),
    ).rejects.toThrow(/password supplied/);
    const mine = "Supplied-Pass-2026!";
    const { passwords } = await tx((db) =>
      rotateSeedLogins(db, plan, { apply: true, supplied: { [ROTATE]: mine } }),
    );
    expect(passwords[ROTATE]).toBe(mine);
  });

  it("refuses to leave no administrator able to sign in", async () => {
    class Rollback extends Error {}
    const attempt = prisma.$transaction(
      async (db) => {
        // Only this test's admin, for the length of this transaction.
        await db.user.updateMany({
          where: { systemRole: "admin", id: { not: ids[ADMIN] } },
          data: { systemRole: "user" },
        });
        await expect(
          rotateSeedLogins(
            db as unknown as typeof prisma,
            readPlan({ disable: [ADMIN] }),
            { apply: true },
          ),
        ).rejects.toThrow(/no administrator/);
        throw new Rollback();
      },
      { timeout: 60_000 },
    );
    await expect(attempt).rejects.toBeInstanceOf(Rollback);
    expect(
      await prisma.account.count({ where: { userId: ids[ADMIN] } }),
    ).toBe(1);
  });

  it("refuses accounts that aren't seed accounts, unknown ones and duplicates across lists", async () => {
    expect(() => readPlan({ rotate: ["someone@gmail.com"] })).toThrow(
      /not a seed account/,
    );
    expect(() => readPlan({ rotate: [ROTATE], disable: [ROTATE] })).toThrow(
      /both lists/,
    );
    expect(() => readPlan({})).toThrow(/names no account/);
    await expect(
      tx((db) =>
        rotateSeedLogins(db, readPlan({ disable: ["nobody.rsl@example.com"] }), {
          apply: false,
        }),
      ),
    ).rejects.toThrow(/No such account/);
  });

  it("runs only on a local or the dev database, whatever the query string says", () => {
    expect(() =>
      assertAllowedDatabase("postgresql://u:p@db.example.net:5432/production"),
    ).toThrow(/Refusing/);
    expect(() =>
      assertAllowedDatabase(
        "postgresql://u:p@localhost:5432/x?host=db.example.net",
      ),
    ).toThrow(/query string/);
    expect(
      assertAllowedDatabase("postgresql://u:p@localhost:5432/x").database,
    ).toBe("x");
  });

  it("writes passwords only outside the repository", () => {
    expect(() => assertSafeOutputPath("passwords.json", process.cwd())).toThrow(
      /outside/,
    );
    const outside = join(mkdtempSync(join(tmpdir(), "rsl-")), "p.json");
    expect(assertSafeOutputPath(outside, process.cwd())).toBe(outside);
  });

  it("generates passwords that meet the policy and differ", () => {
    const many = Array.from({ length: 50 }, generatePassword);
    expect(new Set(many).size).toBe(50);
    for (const p of many) expect(passwordPolicyError(p)).toBeNull();
  });
});
