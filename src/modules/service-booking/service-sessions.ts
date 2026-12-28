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

const DAY_MS = 86_400_000;

/** A weekly or longer rate's period, as `calculateBillingPeriods` counts it. */
const SHARED_PERIOD_MS: Partial<Record<BillingRate, number>> = {
  [BillingRate.weekly]: 7 * DAY_MS,
  [BillingRate.monthly]: 30 * DAY_MS,
  [BillingRate.yearly]: 365 * DAY_MS,
};

/**
 * How many `rate` units the sessions cover. A one-time service is one price
 * for the booking, whatever its sessions (B2).
 *
 * Hourly and daily rates count each session on its own. Weekly and longer
 * rates count the fewest whole periods that cover all of the sessions' time
 * (api#916): the first period starts at the first session's start, and each
 * later one where the earliest booked time it doesn't cover starts. So three
 * evenings in one week are one week. The provider is still reserved for the
 * sessions only (`serviceBookingOverlaps`), not for the periods.
 */
export function sessionPeriods(
  sessions: ServiceSession[],
  rate: BillingRate,
): number {
  if (rate === BillingRate.one_time) return 1;
  // No sessions, no time to bill (callers always pass at least one).
  if (sessions.length === 0) return 0;
  const length = SHARED_PERIOD_MS[rate];
  if (!length) {
    return sessions.reduce(
      (sum, s) => sum + calculateBillingPeriods(s.startAt, s.endAt, rate),
      0,
    );
  }
  const sorted = [...sessions].sort(
    (a, b) => a.startAt.getTime() - b.startAt.getTime(),
  );
  let count = 0;
  let coveredTo = -Infinity;
  for (const s of sorted) {
    const start = s.startAt.getTime();
    const end = Math.max(start, s.endAt.getTime());
    const from = Math.max(start, coveredTo);
    if (end < coveredTo || (end === coveredTo && start < coveredTo)) continue;
    // A session of no length still needs the period it falls in.
    const periods = Math.max(1, Math.ceil((end - from) / length));
    count += periods;
    coveredTo = from + periods * length;
  }
  return Math.max(1, count);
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
