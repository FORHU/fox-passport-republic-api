import WaitlistRepo from "./waitlist.repository";
import { prisma, type AppTransactionClient } from "../../utils/prisma";
import NotificationService from "../notifications/user-notification.service";
import { sendWaitlistSpotAvailableEmail } from "../../utils/emails/waitlist";
import { notFound } from "../../utils/errors";

/** How long an opened spot is held for the next person in line (api#865). */
export const WAITLIST_HOLD_MS = 2 * 60 * 60 * 1000;

const holdEnd = (when: Date) =>
  when.toLocaleTimeString("en-PH", {
    hour: "numeric",
    minute: "2-digit",
    timeZone: "Asia/Manila",
  });

export default class WaitlistSvc {
  static async getActiveEntriesForUser(userId: string) {
    const entries = await WaitlistRepo.findActiveByUser(userId);
    // A hold that ran out but isn't swept yet reads as no hold.
    return entries.map((e) => ({
      ...e,
      offerExpiresAt: activeOffer(e.offerExpiresAt),
    }));
  }

  static async getCurrentAttendees(
    templateId: string,
    db: AppTransactionClient = prisma,
  ): Promise<number> {
    const events = await db.event.findMany({
      where: { templateId },
      select: { id: true },
    });
    if (events.length === 0) return 0;

    const result = await db.booking.aggregate({
      where: {
        eventId: { in: events.map((e) => e.id) },
        status: { notIn: ["cancelled"] },
      },
      _sum: { guestCount: true },
    });
    return result._sum.guestCount ?? 0;
  }

  static async joinWaitlist(templateId: string, userId: string) {
    const template = await prisma.eventTemplate.findUnique({
      where: { id: templateId },
      select: { id: true, maxAttendees: true, name: true },
    });
    if (!template) throw new Error("Template not found");
    if (!template.maxAttendees) {
      throw new Error(
        "This event has no capacity limit — you can book directly",
      );
    }

    const existing = await WaitlistRepo.findEntry(templateId, userId);
    if (existing) {
      const position = await WaitlistRepo.getPosition(templateId, userId);
      const totalWaiting = await WaitlistRepo.countByTemplate(templateId);
      return { entry: existing, position, totalWaiting };
    }

    const currentAttendees = await this.getCurrentAttendees(templateId);
    const held = await WaitlistRepo.countHeld(templateId);
    if (currentAttendees + held < template.maxAttendees) {
      throw new Error("This event is not at capacity — book directly instead");
    }

    let entry: NonNullable<Awaited<ReturnType<typeof WaitlistRepo.findEntry>>>;
    try {
      entry = await WaitlistRepo.create(templateId, userId);
    } catch (err) {
      // The database unique key is the final guard when two joins race.
      if ((err as { code?: string } | null)?.code !== "P2002") throw err;
      const racedEntry = await WaitlistRepo.findEntry(templateId, userId);
      if (!racedEntry) throw err;
      entry = racedEntry;
    }
    const position = await WaitlistRepo.getPosition(templateId, userId);
    const totalWaiting = await WaitlistRepo.countByTemplate(templateId);

    return { entry, position, totalWaiting };
  }

  static async leaveWaitlist(entryId: string, userId: string) {
    const entry = await prisma.waitlist.findUnique({ where: { id: entryId } });
    // DELETE is idempotent for a missing or already removed entry.
    if (!entry) return;
    // Keep foreign entries indistinguishable from missing ones.
    if (entry.userId !== userId) throw notFound("Waitlist entry");

    // Include the owner in the delete so a concurrent ownership change can
    // never turn this into an unscoped delete. A concurrent repeat is harmless.
    await WaitlistRepo.remove(entryId, userId);
  }

  static async getWaitlistStatus(templateId: string, userId?: string) {
    const totalWaiting = await WaitlistRepo.countByTemplate(templateId);

    if (!userId) {
      return {
        isOnWaitlist: false,
        position: null,
        entryId: null,
        totalWaiting,
        offerExpiresAt: null,
      };
    }

    const entry = await WaitlistRepo.findEntry(templateId, userId);
    if (!entry) {
      return {
        isOnWaitlist: false,
        position: null,
        entryId: null,
        totalWaiting,
        offerExpiresAt: null,
      };
    }

    const position = await WaitlistRepo.getPosition(templateId, userId);
    return {
      isOnWaitlist: true,
      position,
      entryId: entry.id,
      totalWaiting,
      offerExpiresAt: activeOffer(entry.offerExpiresAt),
    };
  }

  /**
   * Can [userId] take a place on [templateId]? Spots held for other people
   * on the waitlist count as taken; one held for [userId] does not (api#865).
   */
  static async hasRoomFor(
    templateId: string,
    maxAttendees: number,
    userId: string,
  ): Promise<boolean> {
    const [attendees, heldForOthers] = await Promise.all([
      this.getCurrentAttendees(templateId),
      WaitlistRepo.countHeld(templateId, userId),
    ]);
    return attendees + heldForOthers < maxAttendees;
  }

  /**
   * Spots on [templateId] that can't be booked now: its bookings, plus spots
   * held for people on the waitlist (api#865). What the package page shows.
   */
  static async takenSpots(templateId: string): Promise<number> {
    const [attendees, held] = await Promise.all([
      this.getCurrentAttendees(templateId),
      WaitlistRepo.countHeld(templateId),
    ]);
    return attendees + held;
  }

  /** [userId] booked [templateId]: their place in line, and any hold, end. */
  static async booked(templateId: string, userId: string) {
    await WaitlistRepo.removeForUser(templateId, userId);
  }

  /**
   * Holds every free spot on [templateId] for the next people in line, for
   * WAITLIST_HOLD_MS, and tells them until when (api#865). A spot is free
   * when the bookings and the holds already given leave room. One caller at
   * a time per package (advisory lock), so two instances never hold the same
   * spot twice. Safe to call any time: with no free spot it does nothing.
   */
  static async offerOpenSpots(templateId: string) {
    const now = new Date();
    const until = new Date(now.getTime() + WAITLIST_HOLD_MS);
    const offered = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`waitlist:${templateId}`}, 0))`;
      const template = await tx.eventTemplate.findUnique({
        where: { id: templateId },
        select: { maxAttendees: true },
      });
      if (!template?.maxAttendees) return [];
      const [attendees, held] = await Promise.all([
        this.getCurrentAttendees(templateId, tx),
        WaitlistRepo.countHeld(templateId, undefined, tx),
      ]);
      const free = template.maxAttendees - attendees - held;
      if (free <= 0) return [];
      const next = await WaitlistRepo.nextWaiting(templateId, free, tx);
      if (next.length === 0) return [];
      await tx.waitlist.updateMany({
        where: { id: { in: next.map((e) => e.id) }, offerExpiresAt: null },
        data: { offerExpiresAt: until },
      });
      return next;
    });
    if (offered.length === 0) return [];

    const template = await prisma.eventTemplate.findUnique({
      where: { id: templateId },
      select: { name: true },
    });
    const eventName = template?.name ?? "the event";
    for (const entry of offered) {
      try {
        await NotificationService.create({
          userId: entry.userId,
          type: "waitlist_spot_available",
          title: "A spot opened up!",
          message: `A spot opened for "${eventName}". It's held for you until ${holdEnd(until)}, then it goes to the next person.`,
          metadata: { templateId, offerExpiresAt: until.toISOString() },
        });
      } catch (err) {
        console.error("Failed to create waitlist notification:", err);
      }
      try {
        if (entry.user?.email) {
          await sendWaitlistSpotAvailableEmail({
            to: entry.user.email,
            eventName,
            templateId,
            heldUntil: holdEnd(until),
          });
        }
      } catch (err) {
        console.error("Failed to send waitlist email:", err);
      }
    }
    return offered;
  }

  /**
   * Every 5 minutes (jobs/waitlist-hold.job.ts): holds that ran out end, their
   * people leave the waitlist and are told, and every package with people
   * waiting offers whatever spots are free now, however they were freed.
   */
  static async sweep(now = new Date()) {
    const lapsed = await WaitlistRepo.findLapsedHolds(now);
    for (const entry of lapsed) {
      // Only the instance that removes it tells them.
      const { count } = await WaitlistRepo.removeLapsed(entry.id, now);
      if (count === 0) continue;
      try {
        await NotificationService.create({
          userId: entry.userId,
          type: "waitlist_hold_ended",
          title: "Your held spot was released",
          message: `The spot held for you on "${entry.template.name}" went to the next person. You can join the waitlist again.`,
          metadata: { templateId: entry.templateId },
        });
      } catch (err) {
        console.error("Failed to tell a lapsed waitlist hold:", err);
      }
    }
    for (const templateId of await WaitlistRepo.templatesWithWaiting()) {
      try {
        await this.offerOpenSpots(templateId);
      } catch (err) {
        console.error(`Waitlist offers for ${templateId} failed:`, err);
      }
    }
  }
}

/** A hold that hasn't run out, or null. */
function activeOffer(until: Date | null | undefined): Date | null {
  return until && until > new Date() ? until : null;
}
