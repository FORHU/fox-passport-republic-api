# Customers report problems on every booking, and unattended events complete by themselves

Owner's decisions, 29 Dec 2026 (api#1000). Changes [ADR 0006](0006-unattended-events-are-reviewed-not-settled.md),
which left an event nobody was checked in to waiting for an admin for good.

## Reporting a problem

- The person who booked an event, venue or package reports it with
  `POST /bookings/:id/problems`, from when it is paid until its payouts are due
  (ADR 0017). One not completed yet can always be reported.
- One open report for each booking. While it is open, every payout of the
  booking waits (`booking_disputed`).
- A report has its own row. The booking keeps its status, which already says
  whether anyone was checked in.
- An admin with `disputes:resolve` decides it, with a reason. Nobody decides on
  a booking they made or are paid for. For the customer, the refund is made
  first with the existing tool, so a report can't be closed with it owed.
- Gear and service bookings keep `PATCH /:id/dispute`.

## Completing by itself

- An event flagged for review completes 7 days after its booking ends. The
  booking has to be paid, not cancelled, without an open report, a chargeback
  or an unsettled refund. An admin can still settle it before that.
- It says nothing about attendance: no check-in and no stamp.
- Its payouts go through every check in ADR 0017.
- An event where only some bookings were scanned isn't flagged, so the others
  still wait for a person.

## The start date

`AUTO_COMPLETE_BOOKINGS_ENDING_FROM` is the first end date that completes by
itself, for these and for gear and services. **Unset, nothing does.** Without
it, the first run after a release would pay every old booking at once. Those
are paid only under a settlement the Owner approves. Don't set it before
customers can report a problem in the apps.
