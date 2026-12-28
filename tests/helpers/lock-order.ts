import { prisma } from "../../src/utils/prisma";

/**
 * Whether `act` waits for the booking before it takes any of its lines
 * (api#930). Another transaction holds the booking while `act` starts; once
 * `act` is waiting, that transaction must still be able to take every line.
 * If it can't, the two would deadlock.
 */
export async function takesBookingBeforeLines(
  bookingId: string,
  act: () => Promise<unknown>,
): Promise<boolean> {
  let acting: Promise<unknown> | undefined;
  let inOrder = true;
  await prisma
    .$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT id FROM bookings WHERE id = ${bookingId} FOR UPDATE`;
        acting = act();
        acting.catch(() => {}); // awaited below
        for (let i = 0; ; i++) {
          const [{ waiting }] = await tx.$queryRaw<{ waiting: number }[]>`
            SELECT count(*)::int AS waiting FROM pg_stat_activity
            WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))`;
          if (waiting > 0) break;
          if (i > 200) throw new Error("The action never waited");
          await new Promise((r) => setTimeout(r, 25));
        }
        inOrder = false;
        await tx.$executeRaw`SELECT id FROM event_venue_transactions WHERE "bookingId" = ${bookingId} FOR UPDATE NOWAIT`;
        await tx.$executeRaw`SELECT id FROM event_asset_transactions WHERE "bookingId" = ${bookingId} FOR UPDATE NOWAIT`;
        await tx.$executeRaw`SELECT id FROM event_service_transactions WHERE "bookingId" = ${bookingId} FOR UPDATE NOWAIT`;
        inOrder = true;
      },
      { timeout: 15_000 },
    )
    .catch((e) => {
      if (!/55P03|could not obtain lock/.test(String(e))) throw e;
    });
  await acting;
  return inOrder;
}
