import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  assertLocalDatabase,
  assertTestDatabase,
  localDatabaseProblem,
} from "../src/utils/database-safety";

describe("local database safety", () => {
  it.each(["localhost", "127.0.0.1", "[::1]", "postgres", "local_postgres"])(
    "accepts local host %s",
    (host) => {
      expect(localDatabaseProblem(`postgresql://u:p@${host}/db`)).toBeNull();
    },
  );
  it.each([
    undefined,
    "invalid",
    "https://localhost/db",
    "postgresql://u:p@remote.example/db",
    "postgresql://u:p@localhost/db?host=remote.example",
    "postgresql://u:p@localhost/db?hostaddr=1.2.3.4",
  ])("refuses unsafe target %s", (url) => {
    expect(() => assertLocalDatabase("test", { DATABASE_URL: url })).toThrow();
  });
  it("requires explicit remote opt-in but retains production runtime behavior", () => {
    const env = {
      DATABASE_URL: "postgresql://private:secret@remote.example/db_test",
    };
    expect(() => assertLocalDatabase("test", env)).toThrow(
      /remote.example.*ALLOW_REMOTE_DB=1/,
    );
    expect(() =>
      assertLocalDatabase("test", { ...env, ALLOW_REMOTE_DB: "1" }),
    ).not.toThrow();
    expect(() =>
      assertLocalDatabase("test", { ...env, NODE_ENV: "production" }),
    ).not.toThrow();
    expect(() =>
      assertTestDatabase({ ...env, NODE_ENV: "production" }),
    ).toThrow();
    try {
      assertLocalDatabase("test", env);
    } catch (error) {
      expect(String(error)).not.toMatch(/private|secret/);
    }
  });
  it("never rewrites a non-test target, even with remote opt-in", () => {
    const env = {
      DATABASE_URL: "postgresql://u:p@localhost/dev",
      ALLOW_REMOTE_DB: "1",
    };
    expect(() => assertTestDatabase(env)).toThrow(/ending in _test/);
    expect(env.DATABASE_URL).toBe("postgresql://u:p@localhost/dev");
    expect(() =>
      assertTestDatabase({
        DATABASE_URL: "postgresql://u:p@localhost/db_test?schema=public",
      }),
    ).not.toThrow();
  });
  it.each(["fallback", "override"])(
    "blocks remote dotenv %s before any application imports",
    (mode) => {
      const dir = mkdtempSync(path.join(tmpdir(), "api-837-env-"));
      const helper = path.resolve("tests/helpers/test-environment.ts");
      try {
        const remote =
          "DATABASE_URL=postgresql://private:secret@remote.example/db_test\n";
        writeFileSync(
          path.join(dir, mode === "override" ? ".env.test.local" : ".env"),
          remote,
        );
        const env = { ...process.env };
        delete env.ALLOW_REMOTE_DB;
        delete env.DATABASE_URL;
        if (mode === "override")
          env.DATABASE_URL = "postgresql://u:p@localhost/safe_test";
        const result = spawnSync(
          process.execPath,
          [
            "--import",
            "tsx",
            "-e",
            `require(${JSON.stringify(helper)}).loadTestEnvironment(${JSON.stringify(dir)})`,
          ],
          { env, encoding: "utf8" },
        );
        expect(result.status).not.toBe(0);
        expect(result.stderr).toMatch(/remote.example.*ALLOW_REMOTE_DB=1/);
        expect(result.stderr).not.toMatch(/private:secret/);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
  it.each(["migrate", "db"])(
    "guards direct Prisma %s commands before connecting",
    (command) => {
      const env = {
        ...process.env,
        DATABASE_URL: "postgresql://private:secret@remote.example/db",
      };
      delete env.ALLOW_REMOTE_DB;
      const result = spawnSync(
        process.execPath,
        [
          "-e",
          `process.argv.push(${JSON.stringify(command)});require('./prisma.config.js')`,
        ],
        { env, encoding: "utf8" },
      );
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/remote.example.*ALLOW_REMOTE_DB=1/);
      expect(result.stderr).not.toMatch(/private:secret/);
    },
  );
  it("rejects test database query overrides", () => {
    expect(() =>
      assertTestDatabase({
        DATABASE_URL: "postgresql://u:p@localhost/safe_test?database=dev",
      }),
    ).toThrow();
  });
  it("honors PORT without automatic process termination in the dev command", () => {
    const scripts = JSON.parse(readFileSync("package.json", "utf8")).scripts;
    expect(scripts.dev).not.toMatch(/kill-port|taskkill|pkill/);
    const env = {
      ...process.env,
      PORT: "6012",
      DATABASE_URL: "postgresql://u:p@localhost/port_test",
    };
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "-e",
        "console.log('configured-port=' + require('./src/config.ts').PORT)",
      ],
      { env, encoding: "utf8" },
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("configured-port=6012");
  });
  it.each(["API", "seed"])(
    "blocks remote %s initialization before connecting",
    (target) => {
      const env = {
        ...process.env,
        DATABASE_URL: "postgresql://private:secret@remote.example/db",
        NODE_ENV: "development",
      };
      delete env.ALLOW_REMOTE_DB;
      delete env.ALLOW_SEED;
      const code =
        target === "API"
          ? "require('./src/config.ts')"
          : "require('./prisma/seeder/seed-safety.ts').assertNotProductionSeed('seeding')";
      const result = spawnSync(
        process.execPath,
        ["--import", "tsx", "-e", code],
        { env, encoding: "utf8" },
      );
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/remote.example.*ALLOW_REMOTE_DB=1/);
      expect(result.stderr).not.toMatch(/private:secret/);
    },
  );
});
