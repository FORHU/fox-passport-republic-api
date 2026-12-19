import { afterEach, describe, expect, it, vi } from "vitest";
import { clearRedisPattern } from "./helpers/redis-cleanup";

afterEach(() => vi.unstubAllEnvs());

describe("Redis cleanup database isolation", () => {
  function client(database: number) {
    return {
      sendCommand: vi.fn(async () => `id=123 db=${database} user=default`),
      scanIterator: vi.fn(async function* () {
        yield "rl:login:owned";
      }),
      del: vi.fn(async () => 1),
    };
  }
  it("cleans only the configured connection's index", async () => {
    vi.stubEnv("REDIS_URL", "redis://localhost:6378/0");
    const owned = client(0);
    await clearRedisPattern(owned, "rl:login:*");
    expect(owned.del).toHaveBeenCalledWith(["rl:login:owned"]);
    expect(owned.sendCommand).toHaveBeenCalledTimes(2);
    const other = client(1); // Simulated index only; never connects to Claude's Redis.
    await expect(
      clearRedisPattern(other, "rl:login:*"),
    ).rejects.toThrow(/database 0/);
    expect(other.scanIterator).not.toHaveBeenCalled();
    expect(other.del).not.toHaveBeenCalled();
  });
  it("refuses cleanup if the connection changes database during iteration", async () => {
    vi.stubEnv("REDIS_URL", "redis://localhost:6378/0");
    const changed = client(0);
    changed.sendCommand.mockResolvedValueOnce("db=0").mockResolvedValue("db=1");
    await expect(clearRedisPattern(changed, "*")).rejects.toThrow();
    expect(changed.del).not.toHaveBeenCalled();
  });
  it("defaults to index zero when the URL omits it", async () => {
    vi.stubEnv("REDIS_URL", "redis://localhost:6378");
    await clearRedisPattern(client(0), "rl:login:*");
  });
});
