import type { MatchRequestStatus } from "@prisma/client";

/** A required package line that isn't accepted yet. */
export interface NotReadyLine {
  name?: string | null;
  matchRequestStatus: MatchRequestStatus;
}

// Answered lines that will never be accepted: the Event Foxer has to act.
const CLOSED: readonly MatchRequestStatus[] = ["declined", "expired"];

const names = (lines: NotReadyLine[]) =>
  lines.map((l) => l.name ?? "a Supplier").join(", ");

/**
 * The SUPPLIERS_NOT_READY message (api#748). A declined or expired line is
 * named as such, so the Event Foxer removes or replaces it instead of waiting
 * for an answer that already came. [rule] ends the message.
 */
export function suppliersNotReadyMessage(
  lines: NotReadyLine[],
  rule: string,
): string {
  const declined = lines.filter((l) => l.matchRequestStatus === "declined");
  const expired = lines.filter((l) => l.matchRequestStatus === "expired");
  const waiting = lines.filter((l) => !CLOSED.includes(l.matchRequestStatus));

  const closed: string[] = [];
  if (declined.length) closed.push(`${names(declined)} declined`);
  if (expired.length) closed.push(`${names(expired)} didn't answer in time`);
  const count = declined.length + expired.length;

  return [
    closed.length
      ? `${closed.join("; ")}: remove or replace ${count === 1 ? "it" : "them"}.`
      : "",
    waiting.length ? `Waiting on ${names(waiting)}.` : "",
    rule,
  ]
    .filter(Boolean)
    .join(" ");
}
