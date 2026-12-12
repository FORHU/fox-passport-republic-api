import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { prisma } from "../src/utils/prisma";
import AccountDeletionSvc from "../src/modules/account-deletion/account-deletion.service";

/**
 * DEC-005 (owner decision, 2026-12-12): an account with open business or
 * financial obligations is not deleted. The refusal names what is open, and
 * nothing is revoked or anonymised. Once the obligation is settled, deletion
 * goes ahead.
 */
describe("AccountDeletionSvc — refuses while obligations are open (DEC-005)", () => {
  const runId = Math.random().toString(36).substring(7);
  const ids: Record<string, string> = {};
  const inAWeek = () => new Date(Date.now() + 7 * 86_400_000);

  const mk = async (tag: string) =>
    (
      await prisma.user.create({
        data: {
          email: `oblig_${tag}_${runId}@test.com`,
          password: "pw",
          name: `Oblig ${tag}`,
        },
      })
    ).id;

  const deletionError = async (userId: string) => {
    try {
      await AccountDeletionSvc.anonymize(userId);
      return null;
    } catch (e) {
      return e as Error & { status?: number; code?: string };
    }
  };

  beforeAll(async () => {
    ids.guest = await mk("guest");
    ids.organizer = await mk("organizer");
    ids.helper = await mk("helper");
    ids.investor = await mk("investor");
    ids.free = await mk("free");

    ids.event = (
      await prisma.event.create({
        data: {
          clientId: ids.organizer,
          organizerId: ids.organizer,
          name: "Upcoming event",
          description: "desc",
          eventCategory: "corporate",
          startAt: inAWeek(),
          endAt: inAWeek(),
          guestCount: 2,
          totalAmount: 1000,
        },
      })
    ).id;
    ids.booking = (
      await prisma.booking.create({
        data: {
          eventId: ids.event,
          userId: ids.guest,
          guestCount: 1,
          totalAmount: 1000,
          status: "confirmed",
          startAt: inAWeek(),
          endAt: inAWeek(),
        },
      })
    ).id;
    await prisma.appointment.create({
      data: {
        kind: "check_in_helper",
        status: "active",
        eventId: ids.event,
        userId: ids.helper,
        appointedById: ids.organizer,
      },
    });
    ids.investment = (
      await prisma.partnerInvestment.create({
        data: {
          partnerId: ids.investor,
          type: "financial_capital",
          title: "Share",
          description: "desc",
          monetaryValue: 1000,
          revenueSharePercent: 10,
          targetEventId: ids.event,
          status: "active",
          ownerAcceptedAt: new Date(),
        },
      })
    ).id;
    await prisma.session.create({
      data: {
        id: `oblig_sess_${runId}`,
        token: `oblig_tok_${runId}`,
        userId: ids.guest,
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    });
  });

  afterAll(async () => {
    const users = [
      ids.guest,
      ids.organizer,
      ids.helper,
      ids.investor,
      ids.free,
    ];
    await prisma.partnerInvestment.deleteMany({
      where: { id: ids.investment },
    });
    await prisma.appointment.deleteMany({ where: { eventId: ids.event } });
    await prisma.booking.deleteMany({ where: { id: ids.booking } });
    await prisma.event.deleteMany({ where: { id: ids.event } });
    await prisma.session.deleteMany({ where: { userId: { in: users } } });
    await prisma.user.deleteMany({ where: { id: { in: users } } });
  });

  it("refuses a guest with an upcoming booking, and changes nothing", async () => {
    const err = await deletionError(ids.guest);
    expect(err?.status).toBe(409);
    expect(err?.code).toBe("ACCOUNT_HAS_OBLIGATIONS");
    expect(err?.message).toContain("1 upcoming bookings");

    const user = await prisma.user.findUnique({ where: { id: ids.guest } });
    expect(user?.deletedAt).toBeNull();
    expect(user?.email).toContain("oblig_guest_");
    expect(await prisma.session.count({ where: { userId: ids.guest } })).toBe(
      1,
    );
  });

  it("refuses the organizer of an event with upcoming bookings and an active revenue share", async () => {
    const err = await deletionError(ids.organizer);
    expect(err?.status).toBe(409);
    expect(err?.message).toContain("upcoming bookings on events they run");
    expect(err?.message).toContain("active revenue-share agreements");
  });

  it("refuses an active helper and an investor with an active share", async () => {
    expect((await deletionError(ids.helper))?.message).toContain(
      "active organizer or helper appointments",
    );
    expect((await deletionError(ids.investor))?.message).toContain(
      "active revenue-share agreements",
    );
  });

  it("deletes an account with nothing open", async () => {
    expect(await deletionError(ids.free)).toBeNull();
    const user = await prisma.user.findUnique({ where: { id: ids.free } });
    expect(user?.deletedAt).not.toBeNull();
  });

  it("deletes the guest once the booking is cancelled", async () => {
    await prisma.booking.update({
      where: { id: ids.booking },
      data: { status: "cancelled" },
    });
    expect(await deletionError(ids.guest)).toBeNull();
    expect(await prisma.session.count({ where: { userId: ids.guest } })).toBe(
      0,
    );
  });

  it("still counts a withdrawn share until its notice ends", async () => {
    await prisma.partnerInvestment.update({
      where: { id: ids.investment },
      data: { withdrawnAt: new Date(), shareEndsAt: inAWeek() },
    });
    expect((await deletionError(ids.investor))?.message).toContain(
      "active revenue-share agreements",
    );
    await prisma.partnerInvestment.update({
      where: { id: ids.investment },
      data: { shareEndsAt: new Date(Date.now() - 1000) },
    });
    expect(await deletionError(ids.investor)).toBeNull();
  });
});
