import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "../src/utils/prisma";

/**
 * api#632: no booking gets a ticket code any more (api#634 had the database
 * fill one); the door scans the citizen's personal QR. A code already given
 * stays as it was.
 */
describe("booking ticket codes are retired", () => {
  const run = Math.random().toString(36).slice(2, 8);
  let userId = "";
  let eventId = "";
  const made: string[] = [];

  const book = async (ticketCode?: string) => {
    const b = await prisma.booking.create({
      data: {
        eventId,
        userId,
        guestCount: 2,
        totalAmount: 1000,
        startAt: new Date(),
        endAt: new Date(Date.now() + 3_600_000),
        status: "pending",
        ...(ticketCode ? { ticketCode } : {}),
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

  it("gives a new booking no code", async () => {
    expect((await book()).ticketCode).toBeNull();
  });

  it("keeps a code that was already there", async () => {
    const own = `BKG-OLD${run.toUpperCase()}`;
    expect((await book(own)).ticketCode).toBe(own);
  });
});
