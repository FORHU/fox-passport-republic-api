import { AppError } from "./errors";

/**
 * How a booking's status may change (api#553), for event, gear and service
 * bookings alike. Repositories put these in the `where` of the write, so the
 * check and the change are one step and two requests can't both pass.
 */

/** Not finished yet. A completed or cancelled booking never changes again. */
export const OPEN_STATUSES = ["pending", "confirmed", "active"] as const;

/**
 * A gear or service booking whose last day has passed is over, whatever its
 * status still says: the citizen reports a problem instead of cancelling it
 * (api#894). `end` is the booking's `endDate`, or a service's `scheduledDate`
 * when it has none. This is the same "over" that lets the citizen review it.
 */
export function itemBookingIsOver(
  end: Date | null | undefined,
  now: Date = new Date(),
): boolean {
  return !!end && end.getTime() <= now.getTime();
}

export const ITEM_OVER_CANCEL_MESSAGE =
  "This booking is over, so it can't be cancelled. Report a problem instead if something went wrong.";

/** Paid, so it may be completed, which releases its payouts. */
export const COMPLETABLE_STATUSES = ["confirmed", "active"] as const;

/**
 * api#984: when a gear or service booking completes, which starts its
 * payouts. The customer's confirmation ("It arrived" / "It was done") is
 * their sign-off; until then they can report a problem.
 *
 * - Confirmed by the customer (`active`) and over: it completes. The owner
 *   may complete it then, and the completion sweep does if they don't.
 * - Never confirmed: the sweep completes it this long after it ended, if no
 *   problem was reported (a dispute takes it out of `confirmed`).
 * - The owner can't complete it before the customer confirms or before it
 *   is over, so nobody is paid before delivering.
 */
export const ITEM_UNCONFIRMED_COMPLETE_AFTER_MS = 72 * 60 * 60 * 1000;

export const ITEM_COMPLETE_TOO_EARLY_MESSAGE =
  "This booking completes once the customer confirms it and it is over.";

/** Paid and waiting for the day, so the client may confirm arrival. */
export const ARRIVABLE_STATUSES = ["confirmed"] as const;

/**
 * A booking's new status, as it is written. Completing one says in the same
 * write that its payouts are due, so a stop before they are recorded is found
 * by the payout sweep (api#954).
 */
export const statusChange = <S extends string>(status: S) => ({
  status,
  ...(status === "completed" && { payoutsDueAt: new Date() }),
});

const REQUESTABLE = {
  active: ARRIVABLE_STATUSES,
  completed: COMPLETABLE_STATUSES,
} as const;

export type RequestableStatus = keyof typeof REQUESTABLE;

/**
 * What a booking may be in for someone to ask for `status`. Payment confirms a
 * booking, and cancelling has its own flows that refund and free dates, so
 * neither can be asked for as a status.
 */
export function statusesBefore(status: string) {
  if (status === "active" || status === "completed") return REQUESTABLE[status];
  throw new AppError(`A booking can't be set to ${status} directly`, 409);
}

export function cannotChangeTo(status: string) {
  return new AppError(`This booking can't be ${status} at this stage`, 409);
}
