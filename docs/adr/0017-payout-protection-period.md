# A provider is paid 72 hours after the booking ends or is confirmed

A payout went out the moment a booking was completed, and check-in completes an
event booking while it is still going on. The Owner decided on 29 Dec 2026
(api#984) that a provider is never paid before the booking is over, and that
the customer has 72 hours to report a problem first:

`payoutEligibleAt = max(bookingEndsAt, customerConfirmedAt) + 72 hours`

## Decisions

- **One rule for every booking**: events, venues, packages, gear and services.
  `payoutEligibleAt` in `src/utils/booking-status.ts` is the only place it is
  worked out. The apps show the date the API gives them.
- **Checked when it is sent, from the booking as it is now.** Every way of
  sending goes through `PayoutSvc.attemptTransfer`, which asks
  `PayoutEligibilityRepo`. An extended booking therefore can't be paid by its
  old dates. `Payout.eligibleAt` is a copy that tells the sweep when to try.
- **Event payouts are still recorded at completion**, so the amounts, investor
  shares and refunds work as before. They stay `pending` until they may be sent.
- **Gear and services stay open until then.** The customer can report a problem
  only on an open booking, so the sweep completes it when the period is over.
  Its owner can't complete it sooner.
- **`customerConfirmedAt` is the customer's own confirmation**, by the server's
  clock. An owner starting a booking isn't one. A booking confirmed before this
  existed has none, and counts from its end.
- **The end** is `Booking.endAt`, `AssetBooking.endDate`, or a service's last
  session, else its `endDate`, else its `scheduledDate`.
- **Also held back**: a booking that isn't completed or is disputed, one under an
  open agreement dispute (ADR 0016), a chargeback
  that isn't won, a refund that is pending or failed (one FoxPassport bears
  itself doesn't count), an admin hold, and a dashboard refund nobody assigned.
- **An admin can't send one early either**: a retry gets `PAYOUT_NOT_ELIGIBLE`.
- **The payee sees when and why**: `GET /payouts/me` (`eligibleAt`,
  `delayReason`) and, for gear and services not completed yet,
  `GET /payouts/me/upcoming`.

## Not decided

- **An event, venue or package customer can't report a problem in the apps**, only
  gear and service ones can. Until they can, someone has to tell support, and an
  admin holds the payout (api#609) within the 72 hours.
- **An event nobody was checked in to** is still settled by an admin (ADR 0006),
  so its providers can wait without an end date. A proposal is with the Owner.
- **A lost chargeback** keeps the payout back. An admin records who was
  responsible, with the evidence (api#1003). That record moves no money: taking
  it from a provider needs a signed agreement that allows it, and the Owner.
- **Sponsorships** aren't paid for a booking and still go out on payment (#264 Q8).
