import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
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
    expect(seedPasswordFor("A@example.com", { SEED_PASSWORDS_FILE: file })).toBe(GOOD);
    expect(() =>
      seedPasswordFor("b@example.com", { SEED_PASSWORDS_FILE: file }),
    ).toThrow(/no password for b@example.com/);
    expect(seedPasswordFor("b@example.com", { SEED_PASSWORD: GOOD })).toBe(GOOD);
  });

  it("writes only to a local database, never in production", () => {
    const local = "postgresql://u:p@localhost:5432/db";
    expect(seedTargetProblem({ DATABASE_URL: local })).toBeNull();
    expect(
      seedTargetProblem({ DATABASE_URL: "postgresql://u:p@db.example.net:5432/db" }),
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
});
