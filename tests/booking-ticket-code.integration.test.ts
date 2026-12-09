import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BookingStatus } from "@prisma/client";
import { prisma } from "../src/utils/prisma";
import {
  backfillTicketCodes,
  TICKET_BACKFILL_STATUSES,
} from "../prisma/backfill/booking-ticket-codes";

/**
 * api#634: every booking gets a door ticket code from the database, whatever
 * path creates it, and the backfill gives one to older bookings that can
 * still be scanned or were settled, never to unpaid ones.
 */
describe("booking ticket codes", () => {
  const run = Math.random().toString(36).slice(2, 8);
  let userId = "";
  let eventId = "";
  const made: string[] = [];

  const book = async (status: BookingStatus, ticketCode?: string | null) => {
    const b = await prisma.booking.create({
      data: {
        eventId,
        userId,
        guestCount: 2,
        totalAmount: 1000,
        startAt: new Date(),
        endAt: new Date(Date.now() + 3_600_000),
        status,
        ...(ticketCode !== undefined ? { ticketCode } : {}),
      },
    });
    made.push(b.id);
    return b;
  };

  beforeAll(async () => {
    userId = (
      await prisma.user.create({
        data: {
          email: `ticket_${run}@test.com`,
          username: `ticket_${run}`,
          password: "pw",
          name: "Ticket test",
        },
      })
    ).id;
    eventId = (
      await prisma.event.create({
        data: {
          name: `Ticket Event ${run}`,
          clientId: userId,
          organizerId: userId,
          description: "Desc",
          eventCategory: "other",
          startAt: new Date(),
          endAt: new Date(Date.now() + 3_600_000),
          guestCount: 2,
          totalAmount: 1000,
        },
      })
    ).id;
  });

  afterAll(async () => {
    await prisma.booking.deleteMany({ where: { id: { in: made } } });
    await prisma.event.deleteMany({ where: { id: eventId } });
    await prisma.user.deleteMany({ where: { id: userId } });
  });

  it("gives a new booking a code when none is passed", async () => {
    const a = await book("pending");
    const b = await book("pending");
    expect(a.ticketCode).toMatch(/^BKG-[0-9A-F]{10}$/);
    expect(b.ticketCode).toMatch(/^BKG-[0-9A-F]{10}$/);
    expect(a.ticketCode).not.toBe(b.ticketCode);
  });

  it("keeps a code the app passes, and never changes it", async () => {
    const own = `BKG-OWN${run.toUpperCase()}`;
    const b = await book("confirmed", own);
    await prisma.booking.update({
      where: { id: b.id },
      data: { status: "completed" },
    });
    const after = await prisma.booking.findUniqueOrThrow({
      where: { id: b.id },
    });
    expect(after.ticketCode).toBe(own);
  });

  it("backfills only scannable or settled bookings, once", async () => {
    const byStatus: Record<string, string> = {};
    for (const status of [
      "pending",
      "confirmed",
      "active",
      "completed",
      "cancelled",
      "disputed",
    ] as BookingStatus[]) {
      byStatus[status] = (await book(status, null)).id;
    }

    const changed = await prisma.$transaction((tx) => backfillTicketCodes(tx));
    const mine = changed.filter((c) => made.includes(c.id));
    expect(mine.map((c) => c.status).sort()).toEqual(
      [...TICKET_BACKFILL_STATUSES].sort(),
    );

    const rows = await prisma.booking.findMany({
      where: { id: { in: Object.values(byStatus) } },
      select: { id: true, status: true, ticketCode: true },
    });
    for (const r of rows) {
      if ((TICKET_BACKFILL_STATUSES as readonly string[]).includes(r.status)) {
        expect(r.ticketCode, r.status).toMatch(/^BKG-[0-9A-F]{10}$/);
      } else {
        expect(r.ticketCode, r.status).toBeNull();
      }
    }

    const again = await prisma.$transaction((tx) => backfillTicketCodes(tx));
    expect(again.filter((c) => made.includes(c.id))).toEqual([]);
  });
});
