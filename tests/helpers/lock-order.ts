import { prisma } from "../../src/utils/prisma";

/**
 * Whether `act` waits for the booking before it takes any of its lines
 * (api#930). Another transaction holds the booking while `act` starts; once
 * `act` is waiting, that transaction must still be able to take every line.
 * If it can't, the two would deadlock. Nor may `act` have changed a line by
 * then, in a transaction of its own. `listing` is checked like the lines.
 */
export async function takesBookingBeforeLines(
  bookingId: string,
  act: () => Promise<unknown>,
  listing?: { kind: "asset" | "venue"; id: string },
): Promise<boolean> {
  const lines = async () => {
    const query = {
      where: { bookingId },
      select: { id: true, status: true },
      orderBy: { id: "asc" as const },
    };
    return JSON.stringify([
      await prisma.eventAssetTransaction.findMany(query),
      await prisma.eventServiceTransaction.findMany(query),
      await prisma.eventVenueTransaction.findMany(query),
    ]);
  };
  const before = await lines();
  let acting: Promise<unknown> | undefined;
  let inOrder = true;
  await prisma
    .$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT id FROM bookings WHERE id = ${bookingId} FOR UPDATE`;
        acting = act();
        acting.catch(() => {}); // awaited below
        for (let i = 0; ; i++) {
          // Not pg_stat_activity: a transaction keeps its first look at that.
          const [{ waiting }] = await tx.$queryRaw<{ waiting: number }[]>`
            SELECT count(*)::int AS waiting FROM pg_locks
            WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`;
          if (waiting > 0) break;
          if (i > 200) throw new Error("The action never waited");
          await new Promise((r) => setTimeout(r, 25));
        }
        inOrder = false;
        await tx.$executeRaw`SELECT id FROM event_venue_transactions WHERE "bookingId" = ${bookingId} FOR UPDATE NOWAIT`;
        await tx.$executeRaw`SELECT id FROM event_asset_transactions WHERE "bookingId" = ${bookingId} FOR UPDATE NOWAIT`;
        await tx.$executeRaw`SELECT id FROM event_service_transactions WHERE "bookingId" = ${bookingId} FOR UPDATE NOWAIT`;
        if (listing?.kind === "asset") {
          await tx.$executeRaw`SELECT id FROM assets WHERE id = ${listing.id} FOR UPDATE NOWAIT`;
        } else if (listing) {
          await tx.$executeRaw`SELECT id FROM venues WHERE id = ${listing.id} FOR UPDATE NOWAIT`;
        }
        inOrder = (await lines()) === before;
      },
      { timeout: 15_000 },
    )
    .catch((e) => {
      if (!/55P03|could not obtain lock/.test(String(e))) throw e;
    });
  await acting;
  return inOrder;
}
