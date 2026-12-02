import { AppError } from "./errors";

/**
 * How a booking's status may change (api#553), for event, gear and service
 * bookings alike. Repositories put these in the `where` of the write, so the
 * check and the change are one step and two requests can't both pass.
 */

/** Not finished yet. A completed or cancelled booking never changes again. */
export const OPEN_STATUSES = ["pending", "confirmed", "active"] as const;

/** Paid, so it may be completed, which releases its payouts. */
export const COMPLETABLE_STATUSES = ["confirmed", "active"] as const;

/** Paid and waiting for the day, so the client may confirm arrival. */
export const ARRIVABLE_STATUSES = ["confirmed"] as const;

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
