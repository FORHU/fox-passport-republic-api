import { SupplierDeclineReason, TransactionStatus } from "@prisma/client";
import { AppTransactionClient } from "../../utils/prisma";
import { moveAddedItem } from "../booking/added-item-totals";
import {
  TransactionKind,
  TransactionAction,
  ANSWERED_PAYMENT_WINDOW_MS,
  isWithinDeadline,
  InvalidTransitionError,
  TransactionActorUnauthorizedError,
  DeadlinePassedError,
  DeclineAfterPaymentError,
} from "./transaction-status.types";

/**
 * The ONLY permitted writer of EventAssetTransaction/EventServiceTransaction/
 * EventVenueTransaction status. Controllers must call `transition` with a
 * fixed `action`, never a raw status string — this is what closes the
 * previously-live PATCH /event-transactions/:id/review gap, which accepted
 * any TransactionStatus enum value with no validation of the current row's
 * state at all.
 *
 * Authorization and kind validation both happen IN HERE, not the controller:
 * the row is re-fetched under its own lock and the actor is checked against
 * the row's own providerId/booking-owner field, never a controller-passed
 * claim. Kind confusion is closed structurally — each kind queries its own
 * physical table, so a wrong (kind, id) pair is simply "not found."
 */

// (kind, fromStatus, action) -> toStatus. Absent entries are invalid
// transitions by construction, not by a growing set of special-case checks.
const ALLOWED_TRANSITIONS: Record<string, TransactionStatus> = {
  "asset:pending_provider_confirmation:confirm": TransactionStatus.approved,
  "asset:pending_provider_confirmation:reject": TransactionStatus.rejected,
  "asset:pending_provider_confirmation:expire": TransactionStatus.rejected,
  "asset:pending_provider_confirmation:cancel": TransactionStatus.cancelled,
  "asset:approved:cancel": TransactionStatus.cancelled,
  // A Supplier steps out of a booked event (decline, not reject: reject answers
  // a request, decline leaves one already taken). Only while it is not paid.
  "asset:pending:decline": TransactionStatus.rejected,
  "asset:approved:decline": TransactionStatus.rejected,

  "service:pending_provider_confirmation:confirm": TransactionStatus.approved,
  "service:pending_provider_confirmation:reject": TransactionStatus.rejected,
  "service:pending_provider_confirmation:expire": TransactionStatus.rejected,
  "service:pending_provider_confirmation:cancel": TransactionStatus.cancelled,
  "service:approved:cancel": TransactionStatus.cancelled,
  "service:pending:decline": TransactionStatus.rejected,
  "service:approved:decline": TransactionStatus.rejected,

  // Ordinary venue bookings never enter pending_provider_confirmation
  // (Phase A's affiliation gate is the venue's one-time consent to being
  // listed at all) — cancel applies from either of their two normal
  // statuses. A capacity-overage Request is the one deliberate exception:
  // BookingSvc.createBooking creates its EventVenueTransaction directly in
  // pending_provider_confirmation, needing its own per-booking confirm/
  // reject from the mayor, since exceeding the venue's stated capacity is a
  // real feasibility question the affiliation approval never answered.
  "venue:pending:cancel": TransactionStatus.cancelled,
  "venue:approved:cancel": TransactionStatus.cancelled,
  "venue:pending:decline": TransactionStatus.rejected,
  "venue:approved:decline": TransactionStatus.rejected,
  "venue:pending_provider_confirmation:confirm": TransactionStatus.approved,
  "venue:pending_provider_confirmation:reject": TransactionStatus.rejected,
  "venue:pending_provider_confirmation:expire": TransactionStatus.rejected,
};

// action -> rejectionReason. Deliberately not client-suppliable — reject and
// expire are the only actions that produce a reason, and each has exactly
// one meaning, set here, never accepted as free text from a request body.
const REJECTION_REASON: Partial<Record<TransactionAction, string>> = {
  reject: "provider_declined",
  expire: "deadline_expired",
  // Its own reason, not `provider_declined` (which means "turned down a
  // request"): this one marks a booked event as needing a replacement.
  decline: "supplier_declined",
};

/**
 * Why a Supplier declined. A fixed set, never free text: each value maps to
 * one server-side reason below.
 */
export type DeclineCause = "busy" | "other";

const DECLINE_REASON: Record<DeclineCause, string> = {
  other: "supplier_declined",
  // The Supplier has another booking at that time.
  busy: "supplier_declined_busy",
};

const rejectionReasonFor = (
  action: TransactionAction,
  cause: DeclineCause | undefined,
  current: string | null,
): string | null =>
  action === "decline"
    ? DECLINE_REASON[cause ?? "other"]
    : (REJECTION_REASON[action] ?? current);

/**
 * A Supplier leaving (decline), or a replacement turned down or let lapse
 * (reject, expire): the line now needs replacing, and the 48-hour deadline of
 * ADR 0010 runs from here. Other actions leave the stamp as it is.
 */
const attentionFor = (action: TransactionAction) =>
  action === "decline" || action === "reject" || action === "expire"
    ? { attentionSince: new Date() }
    : {};

/**
 * The Supplier's own reason and note, written when it turns a line down
 * (reject) or leaves it (decline), and cleared there when none is given, so
 * an old answer never shows against a new one (api#476). Other actions leave
 * them as they are.
 */
const declineFor = (
  action: TransactionAction,
  reason: SupplierDeclineReason | undefined,
  note: string | undefined,
) =>
  action === "decline" || action === "reject"
    ? { declineReason: reason ?? null, declineNote: note?.trim() || null }
    : {};

interface TransitionArgs {
  id: string;
  kind: TransactionKind;
  action: TransactionAction;
  /** Only read for `decline`; defaults to "other". */
  cause?: DeclineCause;
  /** Only read for `reject` and `decline` (api#476). */
  reason?: SupplierDeclineReason;
  note?: string;
  actorId?: string; // omitted only for the system-driven "expire" action
}

export default class TransactionStatusSvc {
  static async transition(tx: AppTransactionClient, args: TransitionArgs) {
    await this.lockBooking(tx, args);
    const updated = await this.transitionLine(tx, args);
    await this.dropFromTotal(tx, args, updated);
    const answered =
      args.action === "confirm" ||
      args.action === "reject" ||
      args.action === "expire";
    if (answered && updated.bookingId) {
      // The wait is over for this line: the citizen's time to pay, or to pick
      // a replacement, runs from here (api#539). Each answer moves it, so the
      // last one decides.
      await tx.booking.updateMany({
        where: { id: updated.bookingId, status: "pending" },
        data: { expiresAt: new Date(Date.now() + ANSWERED_PAYMENT_WINDOW_MS) },
      });
    }
    return updated;
  }

  /**
   * An added item its Supplier turned down, or the customer removed, is no
   * longer paid for. Only while the booking is unpaid: a paid one keeps what
   * was paid, and refunds are worked out against it.
   */
  private static async dropFromTotal(
    tx: AppTransactionClient,
    { kind, id, action }: TransitionArgs,
    line: Awaited<ReturnType<typeof TransactionStatusSvc.transitionLine>>,
  ) {
    if (action === "confirm" || kind === "venue") return;
    if (!("inTotal" in line) || line.inTotal !== true || !line.bookingId)
      return;
    const booking = await tx.booking.findUnique({
      where: { id: line.bookingId },
      select: { id: true, eventId: true, status: true },
    });
    if (booking?.status !== "pending") return;
    await moveAddedItem(tx, booking, line, "out");
    const out = { where: { id }, data: { inTotal: false } };
    if (kind === "asset") await tx.eventAssetTransaction.update(out);
    else await tx.eventServiceTransaction.update(out);
  }

  /**
   * The booking before its line, the order every cancellation takes them in, so
   * an answer and a cancellation can't deadlock (api#930). The line is read
   * again once it is locked too.
   */
  private static async lockBooking(
    tx: AppTransactionClient,
    { kind, id }: TransitionArgs,
  ) {
    const query = { where: { id }, select: { bookingId: true } };
    const line =
      kind === "asset"
        ? await tx.eventAssetTransaction.findUnique(query)
        : kind === "service"
          ? await tx.eventServiceTransaction.findUnique(query)
          : await tx.eventVenueTransaction.findUnique(query);
    if (!line?.bookingId) return;
    await tx.$executeRaw`SELECT id FROM bookings WHERE id = ${line.bookingId} FOR UPDATE`;
  }

  private static async transitionLine(
    tx: AppTransactionClient,
    args: TransitionArgs,
  ) {
    switch (args.kind) {
      case "asset":
        return this.transitionAsset(tx, args);
      case "service":
        return this.transitionService(tx, args);
      case "venue":
        return this.transitionVenue(tx, args);
    }
  }

  private static async dbNow(tx: AppTransactionClient): Promise<Date> {
    const rows: { now: Date }[] = await tx.$queryRaw`SELECT NOW() as now`;
    return rows[0].now;
  }

  /** A booking not yet paid is `pending`; anything else is past that. */
  private static assertNotPaid(bookingStatus: string | undefined) {
    if (bookingStatus && bookingStatus !== "pending") {
      throw new DeclineAfterPaymentError();
    }
  }

  private static resolveTransition(
    kind: TransactionKind,
    fromStatus: TransactionStatus,
    action: TransactionAction,
  ): TransactionStatus {
    const key = `${kind}:${fromStatus}:${action}`;
    const toStatus = ALLOWED_TRANSITIONS[key];
    if (!toStatus) throw new InvalidTransitionError(kind, fromStatus, action);
    return toStatus;
  }

  private static async transitionAsset(
    tx: AppTransactionClient,
    { id, action, actorId, cause, reason, note }: TransitionArgs,
  ) {
    await tx.$executeRaw`SELECT id FROM event_asset_transactions WHERE id = ${id} FOR UPDATE`;

    const row = await tx.eventAssetTransaction.findUniqueOrThrow({
      where: { id },
      include: { booking: { select: { userId: true, status: true } } },
    });

    if (action === "confirm" || action === "reject" || action === "decline") {
      if (!actorId || row.providerId !== actorId) {
        throw new TransactionActorUnauthorizedError(
          "Unauthorized: only the provider for this item can confirm, reject or decline it",
        );
      }
    } else if (action === "cancel") {
      if (!row.bookingId || !row.booking) {
        throw new Error("This item is not yet attached to a booking to cancel");
      }
      if (!actorId || row.booking.userId !== actorId) {
        throw new TransactionActorUnauthorizedError(
          "Unauthorized: only the booking owner can cancel this item",
        );
      }
    }
    // action === "expire": system-driven, no actor check.

    if (action === "decline") this.assertNotPaid(row.booking?.status);

    const toStatus = this.resolveTransition("asset", row.status, action);

    if (action === "confirm" || action === "expire") {
      const now = await this.dbNow(tx);
      const withinDeadline = isWithinDeadline(now, row.confirmationDeadline);
      if (action === "confirm" && !withinDeadline) {
        throw new DeadlinePassedError(
          "The confirmation deadline for this item has passed",
        );
      }
      if (action === "expire" && withinDeadline) {
        // Deadline hasn't actually passed yet by the DB's own clock — the
        // sweep job must not expire a row prematurely just because it ran.
        throw new InvalidTransitionError("asset", row.status, action);
      }
    }

    return tx.eventAssetTransaction.update({
      where: { id, status: row.status }, // optimistic re-check, defense in depth alongside the FOR UPDATE lock
      data: {
        status: toStatus,
        rejectionReason: rejectionReasonFor(action, cause, row.rejectionReason),
        ...declineFor(action, reason, note),
        ...attentionFor(action),
      },
    });
  }

  private static async transitionService(
    tx: AppTransactionClient,
    { id, action, actorId, cause, reason, note }: TransitionArgs,
  ) {
    await tx.$executeRaw`SELECT id FROM event_service_transactions WHERE id = ${id} FOR UPDATE`;

    const row = await tx.eventServiceTransaction.findUniqueOrThrow({
      where: { id },
      include: { booking: { select: { userId: true, status: true } } },
    });

    if (action === "confirm" || action === "reject" || action === "decline") {
      if (!actorId || row.providerId !== actorId) {
        throw new TransactionActorUnauthorizedError(
          "Unauthorized: only the provider for this item can confirm, reject or decline it",
        );
      }
    } else if (action === "cancel") {
      if (!row.bookingId || !row.booking) {
        throw new Error("This item is not yet attached to a booking to cancel");
      }
      if (!actorId || row.booking.userId !== actorId) {
        throw new TransactionActorUnauthorizedError(
          "Unauthorized: only the booking owner can cancel this item",
        );
      }
    }

    if (action === "decline") this.assertNotPaid(row.booking?.status);

    const toStatus = this.resolveTransition("service", row.status, action);

    if (action === "confirm" || action === "expire") {
      const now = await this.dbNow(tx);
      const withinDeadline = isWithinDeadline(now, row.confirmationDeadline);
      if (action === "confirm" && !withinDeadline) {
        throw new DeadlinePassedError(
          "The confirmation deadline for this item has passed",
        );
      }
      if (action === "expire" && withinDeadline) {
        throw new InvalidTransitionError("service", row.status, action);
      }
    }

    return tx.eventServiceTransaction.update({
      where: { id, status: row.status },
      data: {
        status: toStatus,
        rejectionReason: rejectionReasonFor(action, cause, row.rejectionReason),
        ...declineFor(action, reason, note),
        ...attentionFor(action),
      },
    });
  }

  private static async transitionVenue(
    tx: AppTransactionClient,
    { id, action, actorId, cause, reason, note }: TransitionArgs,
  ) {
    await tx.$executeRaw`SELECT id FROM event_venue_transactions WHERE id = ${id} FOR UPDATE`;

    const row = await tx.eventVenueTransaction.findUniqueOrThrow({
      where: { id },
      include: { booking: { select: { userId: true, status: true } } },
    });

    if (action === "confirm" || action === "reject" || action === "decline") {
      // confirm and reject only ever reach this for a capacity-overage Request
      // (see the ALLOWED_TRANSITIONS comment); decline is any booked event.
      // Only a capacity-overage Request ever reaches this branch — see the
      // ALLOWED_TRANSITIONS comment. providerId is the venue's mayor.
      if (!actorId || row.providerId !== actorId) {
        throw new TransactionActorUnauthorizedError(
          "Unauthorized: only the venue's mayor can confirm, reject or decline this",
        );
      }
    } else if (action === "cancel") {
      if (!row.bookingId || !row.booking) {
        throw new Error("This item is not yet attached to a booking to cancel");
      }
      if (!actorId || row.booking.userId !== actorId) {
        throw new TransactionActorUnauthorizedError(
          "Unauthorized: only the booking owner can cancel this item",
        );
      }
    }
    // action === "expire": system-driven, no actor check.

    if (action === "decline") this.assertNotPaid(row.booking?.status);

    const toStatus = this.resolveTransition("venue", row.status, action);

    if (action === "confirm" || action === "expire") {
      const now = await this.dbNow(tx);
      const withinDeadline = isWithinDeadline(now, row.confirmationDeadline);
      if (action === "confirm" && !withinDeadline) {
        throw new DeadlinePassedError(
          "The confirmation deadline for this request has passed",
        );
      }
      if (action === "expire" && withinDeadline) {
        throw new InvalidTransitionError("venue", row.status, action);
      }
    }

    return tx.eventVenueTransaction.update({
      where: { id, status: row.status },
      data: {
        status: toStatus,
        rejectionReason: rejectionReasonFor(action, cause, row.rejectionReason),
        ...declineFor(action, reason, note),
        ...attentionFor(action),
      },
    });
  }
}
