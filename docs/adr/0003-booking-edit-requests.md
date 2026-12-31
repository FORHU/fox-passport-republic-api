# Booking edit requests and provider-initiated cancellation (Asset/Service bookings)

Before this decision, a citizen who needed to change guest count/quantity or dates on
an existing paid Asset/Service booking had exactly one option: cancel and rebook from
scratch. Cancelling itself had a second problem — `AssetBookingSvc`/`ServiceBookingSvc`
cancellation just flipped `status` to `cancelled`; no `Refund` row, no Stripe refund
call. Money was lost with zero audit trail. Provider-initiated cancellation (the
provider can't deliver — gear broke, double-booked) had no path at all.

> **Changed by api#851 (Dec 2026):** an accepted purchase is never priced again. The
> "Repricing" and "charged or refunded" points below are replaced by
> [Accepted prices stay](#accepted-prices-stay-api851). Direct venue bookings are
> covered too.

We decided:

- **Scope: Asset & Service bookings only, not venue/event `Booking`.** The venue/event
  flow already has full `CancellationPolicy` + `Refund` + Stripe-refund infrastructure
  ([0002](./0002-stripe-connect-payouts.md)), but is multi-provider (Mayor + Foxers +
  Host on one `Booking`), so "which provider cancels what" needs its own design —
  deferred to a later pass.
- **Repricing reuses `calculateItemsTotal`, never re-derives pricing logic.** A
  `BookingEditRequest`'s `proposedTotalAmount` is computed by re-running the exact same
  `calculateItemsTotal({price, quantity, startDate, endDate, billingRate})` call
  `AssetBookingSvc.create`/`ServiceBookingSvc.create` already use, against the current
  listing price and the proposed quantity/dates — never trusted from the client, never
  a second pricing formula to keep in sync.
  - `ServiceBooking` guest count is capacity only, not a price input —
    `ServiceBookingSvc.create` always passes `quantity: 1` to `calculateItemsTotal`.
    So a guest-count-only edit on a service booking always has `priceDelta === 0`; only
    a date change (which shifts the billing-period count) can move the price.
- **The price difference is charged or refunded, not silently absorbed.** On provider
  approval: `priceDelta > 0` creates a Stripe PaymentIntent for the difference and the
  booking's fields don't change until that's confirmed paid (`confirmDeltaPayment`);
  `priceDelta < 0` fires an immediate partial Stripe refund and applies the change
  right away; `priceDelta === 0` applies immediately. This mirrors Airbnb's alteration-
  request model rather than Agoda's cancel-and-rebook-only model.
- **Provider-initiated cancellation is always a full refund, no cancellation-policy
  tiers.** The citizen didn't cause the cancellation, so they don't eat a fee the way a
  citizen-initiated cancellation would. `AssetBookingSvc.providerCancel`/
  `ServiceBookingSvc.providerCancel` refund 100% of whatever was paid unconditionally.
- **`Refund` is generalized to cover Asset/Service bookings.** It previously only
  related to the venue/event `Booking` + generic `Payment` model. Asset/Service
  bookings settle through their own `paymentTransactionId` field, not a `Payment` row,
  so `Refund` gained nullable `assetBookingId`/`serviceBookingId` columns (and
  `paymentId` became nullable) rather than forcing a fake `Payment` row into existence
  just to satisfy the old required relation.
- **Availability is re-validated at approval time, not just at request time.** The slot
  a citizen requested may have filled in the time it took the provider to respond, so
  `BookingEditRequestSvc.approve` re-runs the same conflict check `create` did before
  actually applying anything.
- **A pending request auto-expires after 48h**, checked lazily on read/approve/decline
  rather than via a new cron job — consistent with there being no existing scheduled-job
  infrastructure in this codebase to plug into.

Considered and rejected: letting the citizen apply guest-count/date changes unilaterally
without provider approval (simpler, but the provider may not actually have the
capacity/availability for the new request — this is exactly the failure mode a "smooth
flow for the user" is supposed to prevent); carving the price delta out of an existing
Payment record instead of a fresh PaymentIntent/refund (would tangle the delta's
lifecycle with the original payment's, when they're logically independent events).

## Accepted prices stay (api#851)

Repricing a whole booking at the listing's current price changed what the citizen had
already agreed to and paid, dropped the discount, and left extra guests uncharged.

- **Every purchase is a row.** `BookingPriceLine` holds what was bought at the price,
  discount and fee agreed: `original` when the booking is made, `addition` and
  `reduction` for each applied change. Rows are only ever added. The booking's own
  amounts stay the sum of its rows, and payouts and refunds read those, so nothing
  works out a fee from a fixed percentage any more.
- **An addition costs today's price plus today's percentage fee.** No second fixed fee,
  no new discount. Moving the same length of time to other dates is free.
- **A reduction comes off the latest purchase first**, at the price paid for it less its
  share of the discount, plus its percentage fee, times what the agreed cancellation
  policy gives back when the change is asked for. That percentage is stored with the
  request and a late answer doesn't move it. The fixed fee stays. What the policy
  kept is not refunded again by a later cancellation, so making a booking smaller and
  then cancelling it never returns more than cancelling it outright. Each reduction row
  names the purchase it comes off, and the breakdown shows what is left, was refunded
  and was kept of every purchase.
- **The quote is stored with the request** and the approval, the payment and the change
  all use it. `quotedDelta` refuses a request whose price moved since it was shown.
- **An unpaid addition changes nothing.** The change is applied when Stripe says it was
  paid, by the app or the webhook, once. One that can no longer be made is refunded in
  full, and a repeated event from Stripe can't make it afterwards. The citizen can
  withdraw it.
- **A change ends after 48 hours, or at the booking's start if that is sooner** (the
  current or the new one), first to be answered and then to be paid. A booking that is
  under way can be extended until it ends. The booking change sweep ends it; the booking
  itself stays as it was.
- **Moving a booking to other dates needs 48 hours' notice** before both starts, the
  platform's rule for package events (ADR 0010), and a booking that has started can't
  be moved. The new dates must be free and the provider must approve.
- **The change and the refund it owes are one transaction, and so are a cancellation and
  its refund.** Both take the booking's row, so at the same moment one comes wholly
  before the other. The `Refund` row is written as pending, then sent to Stripe
  (`refund-outbox.ts`). A refund that got no answer, or that Stripe refused for a
  passing reason, is sent again by the refund sweep, under the same idempotency key, after
  looking for one already made. Only one Stripe will never make becomes `failed`, for
  an admin, and it still counts as owed.
- **An unpaid booking can't be changed**, because its own payment still charges the
  whole total. A booking has one open change at a time.
- **Older bookings** get their rows from their stored totals when a change is first
  asked for, always marked `estimated`. Only the totals were recorded, so the unit
  price, fee percentage, fixed fee and extra guests worked out to price the change are
  never shown as history: the breakdown gives the totals alone.
- **Packages are not changed here.** They keep an agreed price per Supplier line and
  change through ADR 0010.
