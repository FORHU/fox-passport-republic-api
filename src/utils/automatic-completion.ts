/**
 * Bookings complete by themselves, which pays their providers, only when they
 * end on or after `AUTO_COMPLETE_BOOKINGS_ENDING_FROM` (an ISO date). Unset,
 * none do: older ones are paid under a settlement the Owner approves
 * (api#1000), and never because a release switched the sweep on.
 */
export function autoCompleteFrom(): Date | null {
  const set = process.env.AUTO_COMPLETE_BOOKINGS_ENDING_FROM?.trim();
  if (!set) return null;
  const from = new Date(set);
  if (Number.isNaN(from.getTime())) {
    console.error(
      "AUTO_COMPLETE_BOOKINGS_ENDING_FROM is not a date, so no booking completes by itself",
    );
    return null;
  }
  return from;
}
