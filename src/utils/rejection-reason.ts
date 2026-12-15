import { badRequest } from "./errors";

export const REJECTION_REASON_MIN = 10;
export const REJECTION_REASON_MAX = 1000;

/**
 * D6 (owner, 2026-12-15): every admin rejection of a listing or an
 * application carries a reason the applicant reads, saying why and what to
 * fix. Trimmed, then 10 to 1,000 characters. Shared by every reject path so
 * the rule and its message are the same everywhere; services call it, so a
 * caller other than the HTTP route is held to it too.
 */
export function requireRejectionReason(raw: unknown): string {
  const reason = typeof raw === "string" ? raw.trim() : "";
  if (reason.length < REJECTION_REASON_MIN) {
    throw badRequest(
      `Give a reason of at least ${REJECTION_REASON_MIN} characters, so they know what to fix.`,
      "REJECTION_REASON_REQUIRED",
    );
  }
  if (reason.length > REJECTION_REASON_MAX) {
    throw badRequest(
      `Keep the reason to ${REJECTION_REASON_MAX} characters or fewer.`,
      "REJECTION_REASON_TOO_LONG",
    );
  }
  return reason;
}

/**
 * A listing's rejection reason is for its owner and the admins. A list read
 * by anyone else leaves it out (D6): the owner lists answer without sign-in.
 */
export function withoutRejectionReason<T extends object>(rows: T[]): T[] {
  return rows.map((row) => {
    const { rejectionReason: _hidden, ...rest } = row as T & {
      rejectionReason?: unknown;
    };
    return rest as T;
  });
}
