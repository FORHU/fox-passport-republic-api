type CleanupClient = {
  sendCommand(args: string[]): Promise<unknown>;
  scanIterator(options: { MATCH: string }): AsyncIterable<string | string[]>;
  del(keys: string[]): Promise<number>;
};

/** SCAN/DEL operate on the connection's selected DB; refuse a mismatched one. */
export async function clearRedisPattern(client: CleanupClient, match: string) {
  const url = process.env.REDIS_URL;
  const path = url ? new URL(url).pathname : "";
  if (path && !/^\/(?:0|[1-9]\d*)$/.test(path)) {
    throw new Error(
      "Refusing Redis cleanup: invalid configured database index",
    );
  }
  const expected = Number(path.slice(1) || 0);
  async function assertSelectedDatabase() {
    const info = await client.sendCommand(["CLIENT", "INFO"]);
    const actual =
      typeof info === "string" ? /(?:^|\s)db=(\d+)(?:\s|$)/.exec(info) : null;
    if (!actual || Number(actual[1]) !== expected) {
      throw new Error(
        `Refusing Redis cleanup: connection must use configured database ${expected}`,
      );
    }
  }
  await assertSelectedDatabase();
  for await (const keys of client.scanIterator({ MATCH: match })) {
    await assertSelectedDatabase();
    const batch = Array.isArray(keys) ? keys : [keys];
    if (batch.length) await client.del(batch);
  }
}
