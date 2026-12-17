import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  assertSeedDatabaseTarget,
  seedDatabaseFingerprint,
  seedDatabaseMarkerProblem,
  productionSeedProblem,
  seedPassword,
  seedPasswordFor,
  seedTargetProblem,
} from "../prisma/seeder/seed-safety";

/** The seeds have no password of their own, and write only where allowed. */
describe("seed safety", () => {
  const GOOD = "Run-Time-Seed-2026!";

  it("needs SEED_PASSWORD, and one that meets the policy", () => {
    expect(() => seedPassword({})).toThrow(/Set SEED_PASSWORD/);
    expect(() => seedPassword({ SEED_PASSWORD: "lowercaseonly1" })).toThrow(
      /SEED_PASSWORD: Password must contain/,
    );
    expect(seedPassword({ SEED_PASSWORD: GOOD })).toBe(GOOD);
  });

  it("never names the password in an error", () => {
    try {
      seedPassword({ SEED_PASSWORD: "tooShort1!" });
    } catch (e) {
      expect(String(e)).not.toContain("tooShort1!");
    }
  });

  it("reads one account's password from SEED_PASSWORDS_FILE, else SEED_PASSWORD", () => {
    const file = join(mkdtempSync(join(tmpdir(), "seed-")), "p.json");
    writeFileSync(file, JSON.stringify({ "a@example.com": GOOD }));
    expect(
      seedPasswordFor("A@example.com", { SEED_PASSWORDS_FILE: file }),
    ).toBe(GOOD);
    expect(() =>
      seedPasswordFor("b@example.com", { SEED_PASSWORDS_FILE: file }),
    ).toThrow(/no password for b@example.com/);
    expect(seedPasswordFor("b@example.com", { SEED_PASSWORD: GOOD })).toBe(
      GOOD,
    );
  });

  it("writes only to a local database, never in production", () => {
    const local = "postgresql://u:p@localhost:5432/db";
    expect(seedTargetProblem({ DATABASE_URL: local })).toBeNull();
    expect(
      seedTargetProblem({
        DATABASE_URL: "postgresql://u:p@db.example.net:5432/db",
      }),
    ).toMatch(/not a local database/);
    expect(
      seedTargetProblem({ DATABASE_URL: `${local}?host=db.example.net` }),
    ).toMatch(/query string/);
    expect(
      seedTargetProblem({ DATABASE_URL: local, NODE_ENV: "production" }),
    ).toMatch(/production/);
    expect(
      seedTargetProblem({
        DATABASE_URL: local,
        NODE_ENV: "production",
        ALLOW_SEED: "1",
      }),
    ).toMatch(/production/);
    expect(
      seedTargetProblem({
        DATABASE_URL: "postgresql://u:p@db.example.net:5432/db",
        ALLOW_SEED: "1",
      }),
    ).toBeNull();
    expect(seedTargetProblem({})).toMatch(/DATABASE_URL is not set/);
  });

  it("blocks standalone seeds in production even when ALLOW_SEED is set", () => {
    expect(
      productionSeedProblem({ NODE_ENV: "production", ALLOW_SEED: "1" }),
    ).toMatch(/production/);
    expect(
      productionSeedProblem({ NODE_ENV: "development", ALLOW_SEED: "1" }),
    ).toBeNull();
  });

  it("authorizes only the explicitly marked live database and runtime environment", () => {
    const identity = {
      database_name: "foxpassport_test",
      database_oid: 16384,
      server_address: "127.0.0.1",
      server_port: 5432,
      seed_marker: "",
    };
    const targetId = "e4fda4ca-8f7a-44c8-ae2f-33e5df3764be";
    identity.seed_marker = [
      "foxpassport_seed_environment=test",
      `foxpassport_seed_target_id=${targetId}`,
      `foxpassport_seed_identity=${seedDatabaseFingerprint(identity)}`,
    ].join("\n");
    const validEnv = {
      NODE_ENV: "test",
      SEED_DATABASE_TARGET_ID: targetId,
      ALLOW_SEED: "1",
    };

    expect(seedDatabaseMarkerProblem(identity, validEnv)).toBeNull();
    expect(
      seedDatabaseMarkerProblem(identity, {
        ...validEnv,
        NODE_ENV: "development",
      }),
    ).toMatch(/environment does not match/);
    expect(
      seedDatabaseMarkerProblem(identity, {
        ...validEnv,
        SEED_DATABASE_TARGET_ID: "",
      }),
    ).toMatch(/does not authorize/);
    expect(
      seedDatabaseMarkerProblem(identity, {
        ...validEnv,
        NODE_ENV: "production",
      }),
    ).toMatch(/explicitly development or test/);
    const productionTarget = {
      ...identity,
      seed_marker: identity.seed_marker.replace(
        "foxpassport_seed_environment=test",
        "foxpassport_seed_environment=production",
      ),
    };
    expect(
      seedDatabaseMarkerProblem(productionTarget, {
        ...validEnv,
        NODE_ENV: "development",
      }),
    ).toMatch(/environment does not match/);
    expect(
      seedDatabaseMarkerProblem(
        { ...identity, database_name: "foxpassport_prod" },
        validEnv,
      ),
    ).toMatch(/identity does not match/);
    expect(
      seedDatabaseMarkerProblem({ ...identity, seed_marker: null }, validEnv),
    ).toMatch(/no complete seed authorization/);
    expect(
      seedDatabaseMarkerProblem(
        { ...identity, seed_marker: "malformed" },
        validEnv,
      ),
    ).toMatch(/missing or malformed/);
  });

  it("fails closed if the live database identity cannot be queried", async () => {
    const queryable = {
      query: vi.fn().mockRejectedValue(new Error("private error")),
    };
    const exit = vi.spyOn(process, "exit").mockImplementation(((
      code?: number,
    ) => {
      throw new Error(`exit ${code}`);
    }) as never);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(
      assertSeedDatabaseTarget(queryable, "test seeder"),
    ).rejects.toThrow("exit 1");
    expect(exit).toHaveBeenCalledWith(1);
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining("database authorization could not be verified"),
    );
    expect(error.mock.calls.flat().join(" ")).not.toContain("private error");

    exit.mockRestore();
    error.mockRestore();
  });

  it("checks production before the ALLOW_SEED bypass in every standalone seeder", () => {
    const standaloneSeeders = [
      "decline-scenario.seeder.ts",
      "door-guests-scenario.seeder.ts",
      "multirole-scenario.seeder.ts",
      "organizer-scenario.seeder.ts",
      "paws-leaderboard.seeder.ts",
      "perks.seeder.ts",
      "public-events-scenario.seeder.ts",
      "republic-posting-scenario.seeder.ts",
      "voice-chats-scenario.seeder.ts",
    ];

    for (const file of standaloneSeeders) {
      const source = readFileSync(
        join(process.cwd(), "prisma", "seeder", file),
        "utf8",
      );
      const productionGuard = source.indexOf("assertNotProductionSeed(");
      const allowSeedBypass = source.indexOf(
        'if (process.env.ALLOW_SEED === "1") return;',
      );
      const mainBody = source.slice(source.indexOf("async function main()"));
      const databaseGuard = mainBody.indexOf(
        "await assertSeedDatabaseTarget(pool,",
      );
      const firstDatabaseOperation = mainBody.search(/await (?:pool|prisma)\./);

      expect(productionGuard, file).toBeGreaterThanOrEqual(0);
      expect(allowSeedBypass, file).toBeGreaterThan(productionGuard);
      expect(databaseGuard, file).toBeGreaterThanOrEqual(0);
      expect(firstDatabaseOperation, file).toBeGreaterThan(databaseGuard);
    }
  });

  it("guards every package-exposed seed entry point before its first write", () => {
    const manifest = JSON.parse(
      readFileSync(join(process.cwd(), "package.json"), "utf8"),
    ) as { scripts: Record<string, string>; prisma?: { seed?: string } };
    const seedScripts = Object.entries(manifest.scripts).filter(
      ([name]) => name === "seed" || name.startsWith("seed:"),
    );
    if (manifest.prisma?.seed)
      seedScripts.push(["prisma.seed", manifest.prisma.seed]);

    expect(seedScripts).toHaveLength(16);
    for (const [name, command] of seedScripts) {
      const target = command.match(
        /prisma\/(?:seeder\/[^\s]+\.ts|seed\.ts)/,
      )?.[0];
      expect(target, name).toBeTruthy();
      const file = join(process.cwd(), target!.replaceAll("/", "\\"));
      const source = readFileSync(file, "utf8");
      if (name === "seed:reels:remote") {
        const targetGuard = source.indexOf("assertSafeTarget(");
        const mainBody = source.slice(source.indexOf("async function main()"));
        const firstExternalWrite = mainBody.indexOf("new Api(");
        expect(targetGuard, name).toBeGreaterThanOrEqual(0);
        expect(
          mainBody.indexOf("assertSafeTarget("),
          name,
        ).toBeGreaterThanOrEqual(0);
        expect(firstExternalWrite, name).toBeGreaterThan(
          mainBody.indexOf("assertSafeTarget("),
        );
      } else {
        const targetGuard = source.indexOf("assertSeedDatabaseTarget(");
        const mainBody = source.slice(source.indexOf("async function main()"));
        const firstSeedOperation = mainBody.search(
          /await (?!assertSeedDatabaseTarget\(|assertSchemaIsMigrated\(|ffmpegExists\()[\w.$]+\(/,
        );
        expect(targetGuard, name).toBeGreaterThanOrEqual(0);
        expect(firstSeedOperation, name).toBeGreaterThanOrEqual(0);
        expect(
          mainBody.indexOf("assertSeedDatabaseTarget("),
          name,
        ).toBeLessThan(firstSeedOperation);
      }
    }
  });
});
