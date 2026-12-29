import type { BookingProblemStatus } from "@prisma/client";
import { AppError, conflict, notFound } from "../../utils/errors";
import {
  announceToAdmins,
  announceToUser,
} from "../../infrastructure/socket/invalidate";
import { recordAudit, type AuditActor } from "../audit/audit.service";
import NotificationService from "../notifications/user-notification.service";
import BookingProblemRepo, {
  type NotReported,
} from "./booking-problem.repository";

const REFUSED: Record<NotReported, [string, string]> = {
  not_paid: [
    "Only a paid booking that wasn't cancelled can be reported.",
    "PROBLEM_NOT_PAID",
  ],
  already_open: [
    "You already reported a problem with this booking. Our team is reviewing it.",
    "PROBLEM_OPEN",
  ],
  too_late: [
    "The time to report a problem with this booking is over. Contact support instead.",
    "PROBLEM_TOO_LATE",
  ],
};

/**
 * Problems customers report on event, venue and package bookings (api#1000).
 * While one is open the booking's payouts wait (PayoutEligibilityRepo), and
 * the payout sweep sends them once it is decided.
 */
export default class BookingProblemSvc {
  static async report(bookingId: string, reporterId: string, details: string) {
    const done = await BookingProblemRepo.report(
      bookingId,
      reporterId,
      details,
    );
    if (!done) throw notFound("Booking");
    if (!done.problem) throw conflict(...REFUSED[done.why]);
    announceToAdmins("disputes");
    await this.tell(bookingId, ({ name, payeeIds }) =>
      payeeIds.map((userId) => ({
        userId,
        type: "booking_problem_reported",
        title: "A Citizen reported a problem with a booking",
        message: `${name}: ${details} Payment waits while our team reviews it.`,
      })),
    );
    return done.problem;
  }

  static async listMine(bookingId: string, userId: string) {
    const found = await BookingProblemRepo.listForBooker(bookingId, userId);
    if (!found) throw notFound("Booking");
    return found.problems;
  }

  static async list(
    status: BookingProblemStatus | undefined,
    page: number,
    limit: number,
  ) {
    const { items, total } = await BookingProblemRepo.list(status, page, limit);
    return { items, page, total, totalPages: Math.ceil(total / limit) };
  }

  /**
   * An admin decides one. For the customer (`upheld`), the refund is made first
   * with the refund tool, so none is closed with the money still owed.
   */
  static async decide(
    id: string,
    outcome: "upheld" | "dismissed",
    decision: string,
    actor: AuditActor,
  ) {
    const audit = (allowed: boolean, metadata: Record<string, unknown>) =>
      recordAudit({
        actorId: actor.userId,
        actorEmail: actor.email,
        action: "booking.problem.decide",
        targetId: id,
        outcome: allowed ? "allowed" : "refused",
        metadata,
      });
    const problem = await BookingProblemRepo.find(id);
    if (!problem) throw notFound("Reported problem");
    const { bookingId } = problem;
    const { bookerId, payeeIds } = await BookingProblemRepo.parties(bookingId);
    if ([bookerId, ...payeeIds].includes(actor.userId)) {
      await audit(false, { bookingId, reason: "own_booking" });
      throw new AppError(
        "Another admin has to decide this: you booked it or are paid for it.",
        403,
        "OWN_BOOKING",
      );
    }
    if (
      outcome === "upheld" &&
      !(await BookingProblemRepo.refundedSince(bookingId, problem.createdAt))
    ) {
      throw conflict(
        "Refund the booking first, then decide for the customer.",
        "PROBLEM_NEEDS_REFUND",
      );
    }
    const decided = await BookingProblemRepo.decide(
      id,
      outcome,
      actor.userId,
      decision,
    );
    if (!decided) {
      throw conflict("This was already decided.", "PROBLEM_DECIDED");
    }
    await audit(true, { bookingId, outcome, decision });
    announceToAdmins("disputes");
    await this.tell(bookingId, ({ name }) => [
      {
        userId: bookerId,
        type: "booking_problem_decided",
        title: "Your reported problem was reviewed",
        message: `${name}: ${decision}`,
      },
      ...payeeIds.map((userId) => ({
        userId,
        type: "booking_problem_decided",
        title: "A reported problem was reviewed",
        message: `${name}: ${outcome === "upheld" ? "our team ruled for the Citizen." : "our team ruled that the booking stands."}`,
      })),
    ]);
    return decided;
  }

  /** A notice that fails never undoes what it is about. */
  private static async tell(
    bookingId: string,
    notices: (
      p: Awaited<ReturnType<typeof BookingProblemRepo.parties>>,
    ) => { userId: string; type: string; title: string; message: string }[],
  ) {
    try {
      const list = notices(await BookingProblemRepo.parties(bookingId));
      await Promise.all(
        list.map((n) => {
          announceToUser(n.userId, "bookings");
          return NotificationService.create({
            ...n,
            metadata: { link: `/booking/${bookingId}` },
          });
        }),
      );
    } catch (e) {
      console.error(`Problem notices failed for booking ${bookingId}`, e);
    }
  }
}
