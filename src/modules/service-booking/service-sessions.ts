import { BillingRate } from "@prisma/client";
import { AppError } from "../../utils/errors";
import { calculateBillingPeriods } from "../../utils/pricing";

/**
 * api#857: the separate stretches of time one service booking reserves, such
 * as a performer on two evenings. The customer pays for the sessions, not for
 * the gaps between them, and the provider stays free in those gaps.
 *
 * An app that sends one `scheduledDate`/`endDate` books one session, priced
 * exactly as before.
 */
export interface ServiceSession {
  startAt: Date;
  endAt: Date;
}

export const MAX_SERVICE_SESSIONS = 14;

const invalid = (message: string) =>
  new AppError(message, 400, "INVALID_SESSIONS");

/**
 * The booking's sessions in time order. Either `sessions` (one or more) or a
 * single `scheduledDate` with an optional `endDate`, as older apps send.
 */
export function readSessions(input: {
  scheduledDate?: string;
  endDate?: string;
  sessions?: { startAt: string; endAt: string }[];
}): ServiceSession[] {
  if (!input.sessions) {
    if (!input.scheduledDate) throw invalid("Choose when the service starts.");
    const startAt = new Date(input.scheduledDate);
    const endAt = input.endDate ? new Date(input.endDate) : startAt;
    return [{ startAt, endAt }];
  }
  if (input.sessions.length === 0)
    throw invalid("Choose at least one session.");
  if (input.sessions.length > MAX_SERVICE_SESSIONS)
    throw invalid(
      `A booking can hold up to ${MAX_SERVICE_SESSIONS} sessions. Book the rest separately.`,
    );
  const sessions = input.sessions
    .map((s) => ({ startAt: new Date(s.startAt), endAt: new Date(s.endAt) }))
    .sort((a, b) => a.startAt.getTime() - b.startAt.getTime());
  for (const [i, s] of sessions.entries()) {
    if (s.endAt.getTime() <= s.startAt.getTime())
      throw invalid("Each session must end after it starts.");
    const before = sessions[i - 1];
    if (before && s.startAt.getTime() < before.endAt.getTime())
      throw invalid(
        "Sessions can't overlap. Change the times, then try again.",
      );
  }
  return sessions;
}

/** The first start and the last end: what `scheduledDate` and `endDate` store. */
export function sessionSpan(sessions: ServiceSession[]): ServiceSession {
  return {
    startAt: sessions[0].startAt,
    endAt: sessions[sessions.length - 1].endAt,
  };
}

/**
 * How many `rate` units the sessions cover, added up session by session. A
 * one-time service is one price for the booking, whatever its sessions (B2).
 */
export function sessionPeriods(
  sessions: ServiceSession[],
  rate: BillingRate,
): number {
  if (rate === BillingRate.one_time) return 1;
  return sessions.reduce(
    (sum, s) => sum + calculateBillingPeriods(s.startAt, s.endAt, rate),
    0,
  );
}

/** Prisma filter: a booking that reserves some time between `start` and `end`. */
export function serviceBookingOverlaps(start: Date, end: Date) {
  return {
    OR: [
      // Made since sessions exist: only its sessions are reserved.
      { sessions: { some: { startAt: { lt: end }, endAt: { gt: start } } } },
      // Older: its whole span, where a missing end is the same day.
      {
        sessions: { none: {} },
        scheduledDate: { lt: end },
        OR: [
          { endDate: { gt: start } },
          { endDate: null, scheduledDate: { gt: start } },
        ],
      },
    ],
  };
}
