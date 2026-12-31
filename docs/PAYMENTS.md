# Payments — how money moves through FoxPassport Republic

**Written 15 Sep 2026**, from a full trace of the current code (not just the docs it started from); §1, §2 and §5 updated 11 Nov 2026 for the Event payment breakdown (#264); §2, §3 and §6 updated 16 Nov 2026 for Stripe payout setup (api#363); §2 and gap 10 updated 18 Nov 2026 for ₱0 payouts, the cancel-during-transfer race (api#395) and Accounts v2 (api#396). Companion to `docs/adr/0009-event-commission-and-category-fees.md` (which replaces `docs/adr/0001-host-markup-and-server-computed-event-total.md`) and `docs/adr/0002-stripe-connect-payouts.md` — those record _why_ the original decisions were made; this records _what the system actually does today_, including where it has drifted from those decisions. See the **Summary of gaps** at the end for the drift.

There are **two parallel checkout systems** in this codebase today, sharing one Stripe account and one `Payment`/`Payout`/`Refund` ledger:

- **Direct booking** — Asset, Service, or Venue booked outright, or an Event booked from a template. The original system.
- **Central Payment** — a newer, generic Invoice → Checkout → Payment → Payout pipeline. Currently only used for two things: paying for an Event's already-accepted vendor transactions in one consolidated checkout, and paying an accepted sponsorship proposal.

Neither replaces the other. Know which one a given screen is using before you touch it.

---

## 1. The money model

### 1.0 Which fees apply: the fee policy

Every ordinary price is worked out under one of two policies, never both (`src/modules/fee-policy/fee-policy.ts`):

- **`legacy`** (in force until a version is activated): the separate fees below. 5% on a direct booking; 5% plus a 3% processing fee on an Event.
- **`unified`**: one FoxPassport service fee for Events, packages, venues, gear, services and anything added to them. The engine then reads no `PlatformFeeConfig` rule and charges no processing fee, so nothing has to be switched off by hand. It is a percentage of the Supplier's price only (after a discount, on a direct booking), never of the commission or of another fee. A rate for one kind of booking counts only while `overridesEnabled` is on.

Sponsorships and Token purchases keep their own fees under both. The `lower_fees` and `service_lower_fees` perks still remove the fee on a direct booking.

- **Versions** (`fee_policy_versions`): one draft at a time; an activated version never changes (database trigger). The last one activated is in force. Going back is a new version with mode `legacy`.
- **A booking keeps its policy**: `feePolicyId` on `events`, `asset_bookings`, `service_bookings` and `match_quotes` (null = `legacy`). What is added to a booking, or replaced in it, is priced with `bookedUnder: booking.feePolicyId`.
- **Admin** (`fees:manage`, under `/admin/platform-fee-configs`): `GET /policy` (in force, draft, history, and each kind's fees now and under the draft), `PUT` and `DELETE /policy/draft`, `POST /policy/draft/activate { id, reviewedAt, approvalReference }`, `POST /policy/legacy { approvalReference }`. Every change is audited (`feePolicy.*`).
- **Activation is off** until the owner approves the rate: `UNIFIED_FEE_ACTIVATION_ALLOWED=1`. Going back never needs it.
- While `unified` is in force, the separate fees only price additions to older bookings, so they can't be edited (`FEE_POLICY_UNIFIED`), except sponsorships.

### 1a. Event pricing: the per-line breakdown (#264, Nov 2026)

Every Foxer line on an Event (venue, gear, service) is priced on its own, then summed. Decided in ADR 0009, which replaces ADR 0001.

```
per line:
  price          = the Foxer's own listing price (× quantity for gear);
                   an approved venue affiliation's agreed price counts as the Mayor's own
  commission     = price × EventFoxer's commissionPct / 100     → paid to the EventFoxer
  platformFee    = price × fee rule % / 100                    → kept by FoxPassport
  processingFee  = price × PROCESSING_FEE_PERCENT / 100 (3%)   → kept by FoxPassport
  lineTotal      = price + commission + platformFee + processingFee
each amount rounded half-up to 2 decimals per line; Event totals are sums of the rounded lines
```

- **Commission:** one rate per EventFoxer (`users.commissionPct`, 0–100), set with `GET`/`PUT /v1/profile/commission`. It applies to every Event they run. An Event copies the rate when it is created (`events.commissionPct`), so a later change never moves a booked Event's price.
- **FoxPassport fee:** set by the admin per category, through `PlatformFeeConfig` rules with `transactionType = "event_item"` (`category` = item type, `subcategory` = listing category). The most specific rule wins. A default rule (5%, migration `20261109130000_add_default_event_item_fee_rule`) covers everything else. The fee is charged on the Foxer price only, never on the commission.
- **Processing fee:** an admin's `event_processing` fee rule, or `PROCESSING_FEE_PERCENT` (default 3%, checked at startup) without one.
- **Setting the rates:** `GET /admin/platform-fee-configs/settings` gives what each fee is now, and `PUT /admin/platform-fee-configs/settings/:key` changes one: `event_item`, `event_processing`, `venue`, `asset`, `service` or `sponsorship`. The last four fall back to `PLATFORM_FEE_PERCENT`. A booking keeps the rates it was priced with.
- **Code:** the pure maths is `buildEventBreakdown` in `src/modules/pricing/event-breakdown.ts`; `PricingSvc.calculateEventBreakdown` adds the fee rules. It prices Events in `BookingSvc.bookFromTemplate` and `EventRequestSvc.spawnRequestFromTemplate`, their lines in `EventTransactionSvc.createTransactionsFromTemplate`, an item added after booking in `BookingSvc.addAdHocItem`, and the template's displayed price in `EventTemplateSvc.getTemplateById`. Event checkout uses `calculateEventBreakdownForLines` for a line with no stored snapshot. On these paths the client never supplies a price. `EventRequestSvc.createDirectEvent` doesn't use it: a direct Event has no Foxers, so it stores `totalAmount: 0` and no rate, and ignores a client-sent total. Matching a Foxer (`matchItem`/`respondToMatch`) prices nothing.
- **Stored:** the Event stores `commissionPct`, `itemsTotal`, `hostMarkupAmount` (= the commission total), `platformFeeAmount`, `processingFeeAmount` and `totalAmount`. Each transaction row stores its line's snapshot: `category`, `commissionPct`, `commissionAmount`, `platformFeePct`, `platformFeeAmount`, `processingFeeAmount`.
- **Older Events** (`commissionPct` null) keep the old Host Markup pricing and checkout.
- **An item added to an unpaid booking** (`POST /bookings/:id/items`) is priced the same way and goes into every stored total at once, with the booking's unpaid invoice (`moveAddedItem`, `src/modules/booking/added-item-totals.ts`). It comes out again when its Supplier refuses or doesn't answer, or the customer removes it before paying. `inTotal` on the line records which. `GET /bookings/:id/items/prices` gives what each listing would add, everything included, from the same calculation.
- **Vouchers** aren't offered on these Events yet (`VOUCHERS_NOT_OFFERED_ON_EVENTS`).

Worked example (10% commission): venue 10,000 (5% default fee) + catering 5,000 (6% catering rule) = 15,000 + 1,500 commission + 800 fees + 450 processing = **17,750**.

Direct single-provider bookings and booking edit requests get their fee from `PricingSvc.directBookingFee` (§1b).

### 1b. Direct single-provider bookings (Asset / Service / Venue) — no Host Markup

```
itemsTotal          = calculateItemsTotal({ price, quantity, startDate, endDate, billingRate })
effectiveFeePercent = PricingSvc.directBookingFee(...)   // 0 with the owner's "lower_fees" Passport perk
platformFeeAmount   = itemsTotal * (effectiveFeePercent / 100)
totalAmount         = itemsTotal + platformFeeAmount
```

`AssetBookingSvc.create` (`src/modules/asset-booking/asset-booking.service.ts:42-95`), `ServiceBookingSvc` mirrors it. `src/utils/pricing.ts` (`calculateItemsTotal`, `calculateBillingPeriods`, `toStripeCents`) is the shared arithmetic — no pricing policy of its own.

The server works out the total for all three; a `totalAmount` sent by an app is never used (`BookingSvc.priceVenueBooking` and its gear and service counterparts).

**Not paid in time.** A booking nobody paid for is cancelled 30 minutes after it was made (`PENDING_PAYMENT_TTL_MS`), so its dates are free again, and the customer is told. Venue and event bookings go through `PaymentRepo.cancelExpiredPayments`; gear and service bookings, which have no `Payment` until they are paid, through `lapseUnpaid`. A payment that still arrives is given back in full.

### 1c. Central Payment's pricing engine (`PricingSvc`) — a third, separate formula

```
subtotal → (voucher discount, if any) → discountedSubtotal → (+ platformFee from PlatformFeeConfig) → finalAmount
```

`PricingSvc.calculatePrice` (`src/modules/pricing/pricing.service.ts:171-239`). Platform fee here comes from an admin-configurable `PlatformFeeConfig` table matched by transaction type/category, resolved by specificity (`resolvePricingRule`, same file, lines 37-79) — a completely separate mechanism from the flat `PLATFORM_FEE_PERCENT` env constant used in §1a/§1b.

**Event checkout (#264, Nov 2026):** an Event priced with the breakdown (§1a) doesn't use this formula. `EventCheckoutSvc` charges each payable line's stored snapshot: price, commission, FoxPassport fee and processing fee. A line with no snapshot yet (an item added after booking) is priced at checkout with the Event's own rate, and its snapshot is stored then. The invoice's `platformFeeSnapshot` records every line (`kind: "event_breakdown"`; written and read only through `src/modules/payment/event-breakdown-snapshot.ts`). Refunds and payouts read the amounts from there. Older Events still go through `calculatePrice`.

---

## 2. Getting paid: Stripe Connect

**Onboarding.** Every supply-side role — Venue, Gear, Service, Performer, Event Foxer — holds `payouts:onboard` (`src/types/permissions.ts`) and onboards identically: `StripeConnectSvc.createExpressAccount` creates the connected account, `createOnboardingLink` returns Stripe's hosted onboarding URL (the web, and since mobile#465 the app in an in-app browser). The `account.updated` webhook keeps `User.stripeChargesEnabled`/`stripePayoutsEnabled`/`stripeOnboardingComplete` current.

**Accounts v2 (api#396, Nov 2026).** New accounts are created through `POST /v2/core/accounts` (a Stripe account that sets up Connect fresh refuses v1 `stripe.accounts.create`): Express dashboard, the `recipient` configuration requesting `stripe_balance.stripe_transfers` (Stripe adds `stripe_balance.payouts` itself and refuses it in the request), the platform collecting fees and carrying losses (which Stripe requires for the Express dashboard), and `identity.country` from `STRIPE_CONNECT_ACCOUNT_COUNTRY`, or else the platform account's own country (read once), which is what v1 gave an account created without one. Stripe doesn't support accounts in the Philippines, so `ph` is not an option. stripe-node 18 has no typed v2 accounts, so it is a `rawRequest` with API version `2025-12-15.clover` for that request only, and an idempotency key per user. Nothing else changed: Stripe takes a v2 account's id on v1 endpoints (account links and sessions, `accounts.retrieve`, transfers, reversals), and still sends v1 `account.updated` for it to the Connect endpoint. Accounts created earlier through v1 are untouched.

**Mechanism.** Separate Charges and Transfers: the citizen's payment always lands in the platform's own Stripe balance first. Money moves out later, per recipient, via `stripe.transfers.create({ destination: ... })` — one shared function, `PayoutSvc.fireTransfer` (`src/modules/payout/payout.service.ts`), used by both checkout systems. Idempotent by `@@unique([sourceType, sourceId, providerId])` on `Payout` — a retried webhook can't double-pay.

**Sending a transfer (api#363, Nov 2026).**

- **Funded from the client's charge.** Each payout creator passes the payment it is paid from (the line's paid invoice `Payment.providerReference`, else the booking's `stripePaymentId`). `fireTransfer` resolves it to the charge (`PaymentIntent.latest_charge`) once, stores it as `Payout.sourceChargeId`, and sends it as `source_transaction`, so the transfer waits for the charge's funds to settle instead of failing on the platform's available balance. If Stripe says that charge can't fund it (`param: "source_transaction"`), the same attempt falls back to the balance, as every transfer did before.
- **Sent in the currency Stripe settled (`PAYOUTS_IN_SETTLED_CURRENCY=1`, off by default).** Pesos paid to our US account settle in dollars, and Stripe refuses a peso transfer. With the switch on, a payout takes the same share of what its charge settled at: ₱100 of a ₱105 charge that settled at $1.63 is sent as $1.55. The payout keeps its own amount and currency, plus what was sent (`settledAmount`, `settledCurrency`), and refunds take back the same share. If Stripe can't give the settled amount yet, the payout waits for the next sweep. A payout with no source charge (a booking with a paid later change) is still sent as before. This opens no new country: Connect doesn't pay out to the Philippines.
- **Paid once (api#934).** What is sent is stored as a `PayoutSend` before Stripe is asked: idempotency key `payout:<id>:<attempt>`, amount, currency, account and charge. A partial unique index allows one open send per payout. It closes as `sent`, `refused` (Stripe answered 4xx: no money moved) or `dropped` (the payout was cancelled and Stripe has no such transfer). With no answer it stays open and the payout stays `pending`: `payout-sweep.job.ts` looks for the transfer by `metadata.payoutId`, then repeats the same request with the same key. Only a refusal allows a new key. A retry during an open send answers 409 `PAYOUT_BEING_SENT`. The sweep also sends payouts a stopped process left `pending`, only those with `autoSend` (made since api#934).
- **Failures say why** (`Payout.failureReason`, `failureMessage`):

  | `failureReason`   | Meaning                                                                    | Retried by                                                                                   |
  | ----------------- | -------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
  | `not_onboarded`   | No Connect account, or it can't receive payouts yet                        | `account.updated` with `payouts_enabled` (`PayoutSvc.retryNotOnboardedForUser`), or an admin |
  | `stripe_error`    | Stripe refused the transfer                                                | An admin: `POST /v1/admin/payouts/:id/retry` (`payments:manage`)                             |
  | `source_refunded` | Refunds took all of it before anything was sent (`reversePayoutForSource`) | Never                                                                                        |

  Admins list them with `GET /v1/admin/payouts?status=failed&failureReason=` (`payments:read:all`), in the web admin console's Payouts section (app#346). A retry is audited (`payout.retry`).

- **Nothing to pay, no payout (api#395).** A share that rounds to ₱0 (a Direct venue booking's EventFoxer markup, a commission on lines never charged, a tiny sponsorship after fees) creates no `Payout` row: Stripe refuses a ₱0 transfer. A ₱0 row from before is never sent, skipped by the onboarding retry, and refused by the admin retry (`409 PAYOUT_ZERO_AMOUNT`).
- **Refunds come off a payout by their amount (api#928, api#929).** Each refund records one `PayoutDeduction` per recipient, with a unique `key`, whether or not the payout exists yet. It is taken off under the payout's row lock: an unsent payout is lowered (`payoutAmount`; `allocationAmount` keeps the original) and is voided only at zero, a sent one is reversed by that much, and one that doesn't exist yet is lowered before its first transfer. A transfer that went out with more while it was being lowered is paid as sent and the difference is reversed. A reversal Stripe didn't answer is tried again by the refund sweep, which first looks for it by `metadata.deductionId`; one Stripe refused is noted in `reversalError` for an admin.
- **Investors share a refund (api#937).** Their revenue share is of what is left after refunds. A deduction from the owner of a venue line or of the commission is split, once (`sharedAt`), between the owner and the `investor_revenue_share` payouts on the same `sourceId`, in the proportions of their `allocationAmount`: a refund of 500 on 800 + 200 takes 400 and 100. Later changes to an agreement don't move past proportions, and refunds taken off before this rule stay as they were. All payouts of a booking are recorded in one statement before any is sent (`payTogether`), so a refund always finds everyone it is shared by.
- **Gear and service bookings follow the same rule (api#938).** A refund of one takes `refund × owner's amount ÷ what the client paid` off its payout, before or after it is sent. It used to void the whole unsent payout, or note a debt in `itemRefundAmount`; payouts noted that way stay as they are, for an admin.
- **Refunds made in Stripe's dashboard (api#938).** Not supported, but detected: on `charge.refunded`, `refund.updated` and by an hourly search of the last 7 days (`OutsideRefundSvc`). A refund without our `metadata.refundId` is recorded once (`Refund.external`) and counts towards what can still be refunded. It comes off the payouts by itself when it is clear whose it was: a gear or service booking, an Event with one line, a sponsorship, or when nothing is left of what was paid. Otherwise a `RefundReview` is opened, payouts of those bookings are not sent (`PAYOUT_REFUND_UNASSIGNED` on a retry), and an admin says what it was for: `GET /v1/admin/refunds/unassigned`, `POST /v1/admin/refunds/:id/assign` with `{ for: "line", lineId }`, `{ for: "booking" }` (everyone gives back their part) or `{ for: "platform" }` (nobody does). `refunds:manage`, audited as `refund.assign`. A transfer reversed in the dashboard is counted on `transfer.reversed`, **which the Stripe webhook endpoint must be subscribed to**.
- **Completed means payouts are due (api#954).** The write that completes a booking also sets its `payoutsDueAt`; recording its payouts clears it. The payout sweep records those still due after 5 minutes (`PayoutSvc.payMissing`). Write a completed status only through `statusChange` (`utils/booking-status.ts`). Bookings completed before this have no mark and are never paid by the sweep.
- **Sent 72 hours later (api#984, ADR 0017).** Nothing is sent before 72 hours after the booking ends or the customer confirms it, whichever is later, nor while it is disputed, charged back or has an unsettled refund. `PayoutEligibilityRepo` decides at each send, from the booking as it is then; `Payout.eligibleAt` only tells the sweep when to try. Gear and service bookings stay open until then and are completed by `item-booking-completion.job.ts`.
- **Cancelled while the transfer is in flight (api#395).** A payout is marked `paid` only if it is still `pending`. If `reversePayoutForSource` voided it meanwhile (`source_refunded`), the transfer that just went out is reversed in full, its id is kept on the row (`providerReference`), and the row stays `source_refunded`. `reversePayoutForSource` likewise reverses a transfer an earlier attempt sent but couldn't record (found by `metadata.payoutId`). Both use one idempotency key per transfer (`payout:<id>:reversal:<transfer>`); a failed reversal is logged and noted on the row for manual reconciliation.

**Timing, as it is on `staging` (Nov 2026):**

|                | Event lines (direct booking or Central Payment)                                                                                                                                                                                                | Sponsorships (Central Payment)                                                                                   |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Payout fires   | Recorded at `completed` (`PayoutSvc.createPayoutsForEventBooking`), sent 72 hours after the booking ends (ADR 0017)                                                                                                                            | Immediately when the Stripe webhook confirms payment (`allocatePayouts`)                                         |
| Gate           | Check-in / confirmed arrival; a `dispute` blocks it                                                                                                                                                                                            | None                                                                                                             |
| Paid out       | Each Foxer: their line's stored price. The EventFoxer: the commission the paid invoice charged, on lines not rejected or cancelled (an older Event: its `hostMarkupAmount`). Investors with a revenue share take their cut out of the owner's. | Proposal amount minus proportional platform fee and a mocked gateway fee (`itemAmount * 0.029 + 15 * itemRatio`) |
| Never paid out | The FoxPassport fee and the processing fee                                                                                                                                                                                                     | The platform fee                                                                                                 |

Event lines follow ADR-0002 ("trade a payout delay for materially lower clawback risk"). `allocatePayouts` deliberately skips event transactions, so they aren't paid twice. Sponsorships still pay on payment success, pending a product decision (#264 Q8).

**The escrow-sounding fields are dead.** `EventAssetTransaction`/`EventServiceTransaction`/`EventVenueTransaction` have `lockedAt`/`releasedAt`/`stripeTransferId`/`disputeReason`/`disputeAt` columns (`prisma/schema/event.prisma`). Nothing in `src/` reads or writes them. There is no "locked in escrow, awaiting release" state actually modeled anywhere — treat `Payout.status` (`pending`/`paid`/`failed`) as the real, current state machine. Dispute state for a booking lives on the `Booking`/`AssetBooking`/`ServiceBooking` row itself (`ItemBookingStatus.disputed`), not on these transaction rows.

---

## 3. Central Payment — the models

All in `prisma/schema/money.prisma`, spread across `src/modules/payment/` and `src/modules/checkout/` (there is no `central-payment` module despite the name):

| Model                                         | Purpose                                                                                                    |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `Invoice`                                     | What's owed, by whom — subtotal/discount/platform fee/gross, `status`                                      |
| `InvoiceItem`                                 | Line items, each pointing at a `sourceType`/`sourceId` (booking, an event transaction, a sponsorship, ...) |
| `Checkout`                                    | One Stripe Checkout Session attempt against an Invoice                                                     |
| `Payment`                                     | One payment attempt/result — **shared with the direct-booking flow**, now invoice-scoped                   |
| `Payout`                                      | One transfer to one provider for one source — also shared                                                  |
| `Refund`                                      | One refund against a `Payment`                                                                             |
| `Voucher` / `Promotion` / `VoucherRedemption` | Discount codes (§6)                                                                                        |
| `PlatformFeeConfig`                           | Admin-configurable fee rules                                                                               |
| `PaymentProviderEvent`                        | Webhook idempotency log                                                                                    |

Key services: `InvoiceSvc` (`invoice.service.ts`), `CheckoutSvc` + `StripeAdapter` (Stripe Checkout Session creation), `EventCheckoutSvc` (builds invoice items from an Event's accepted transactions, uses a Postgres advisory lock to serialize concurrent checkout creation for the same event), `PartnershipCheckoutSvc` (same pattern for sponsorships), `WebhookSvc` (idempotent webhook processing → marks paid → redeems voucher → `allocatePayouts`).

**One Stripe webhook route** handles both systems: `POST /v1/payments/webhook` → `PaymentController.handleWebhook` branches by event type. `checkout.session.completed`/`.expired` → `WebhookSvc` (Central Payment). Everything else (`payment_intent.succeeded`, `charge.refunded`, `refund.updated`, `account.updated`, `charge.dispute.*`) → the original `PaymentSvc.handleStripeEvent`. Every handled event runs inside `WebhookSvc.processEventWithIdempotency`: a redelivery is skipped, and a failure answers 5xx so Stripe retries.

**What each event does to a direct booking (api#362):**

| Event                           | Payment                                                                                    | Booking                                                                                                                                                                                                                                                                    |
| ------------------------------- | ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `payment_intent.succeeded`      | `pending` or `failed` → `paid`                                                             | `pending` → `confirmed`                                                                                                                                                                                                                                                    |
| `payment_intent.payment_failed` | `pending` → `failed` (linked to the PaymentIntent)                                         | unchanged (`pending`, unpaid); a retry that succeeds settles the same payment. Not retried within 30 minutes, the expiry sweep cancels the `failed` payment and the booking, as it does a `pending` one; a success that arrives after that is logged `[PAYMENT-ATTENTION]` |
| `charge.refunded`               | partial → `partially_refunded`, full → `refunded` (by Stripe's `amount_refunded`)          | unchanged; a full refund on a `pending`/`confirmed`/`active` booking logs `[PAYMENT-ATTENTION]` for a person                                                                                                                                                               |
| `refund.updated` (`succeeded`)  | `partially_refunded` or `refunded`, by the succeeded `Refund` rows against the amount paid | unchanged                                                                                                                                                                                                                                                                  |
| `checkout.session.expired`      | none (Event / Sponsorship invoices only, no booking)                                       | —                                                                                                                                                                                                                                                                          |

A `refunded` payment never moves back to `partially_refunded` (payouts count `partially_refunded` as money kept). The citizen cancellation refund and the admin retry / manual-resolve paths use the same amount rule.

**Two signing secrets (api#363).** Stripe sends events about connected (Foxer) accounts, such as `account.updated` when onboarding finishes, only to a **Connect** endpoint, and every endpoint has its own signing secret. A request is accepted if it verifies against `STRIPE_WEBHOOK_SECRET` (platform endpoint) or `STRIPE_CONNECT_WEBHOOK_SECRET` (Connect endpoint) — `src/utils/stripe-webhook.ts`. Before, only the first was checked, so Connect events were refused and Foxers' onboarding never registered.

### Stripe dashboard setup

Both endpoints point at the same URL, `https://<api host>/api/v1/payments/webhook`.

| Endpoint | Listens to                   | Events                                                                                                                                                                                                                                  | Its secret goes in              |
| -------- | ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| Platform | Events on your account       | `checkout.session.completed`, `checkout.session.expired`, `payment_intent.succeeded`, `payment_intent.payment_failed`, `charge.refunded`, `refund.updated`, `charge.dispute.created`, `charge.dispute.updated`, `charge.dispute.closed` | `STRIPE_WEBHOOK_SECRET`         |
| Connect  | Events on connected accounts | `account.updated`                                                                                                                                                                                                                       | `STRIPE_CONNECT_WEBHOOK_SECRET` |

In production the API refuses to start without `STRIPE_SECRET_KEY` (`sk_…`/`rk_…`) and `STRIPE_WEBHOOK_SECRET` (`whsec_…`); development and tests only warn (`src/utils/stripe-env.ts`). Locally, `stripe listen --events payment_intent.succeeded,payment_intent.payment_failed,charge.refunded,refund.updated,account.updated,charge.dispute.created,charge.dispute.updated,charge.dispute.closed --forward-to localhost:6002/api/v1/payments/webhook --forward-connect-to localhost:6002/api/v1/payments/webhook` forwards both kinds with one secret (recent CLI versions require `--events`).

---

## 4. The checkout UX — two flows, both card-only via Stripe

### Flow A — Direct booking (embedded Stripe Elements)

1. Book an Asset/Service/Venue → `Booking` + `Payment(pending)` created server-side.
2. `POST /v1/payments/create-intent` → Stripe `PaymentIntent` → `clientSecret` returned.
3. `CheckoutClient.tsx` mounts Stripe `<Elements>` in-page — card entered without leaving the site.
4. `payment_intent.succeeded` webhook → `Payment` marked paid, booking → `confirmed`.
5. Redirect to `/checkout/success` (no query param) → old-flow success screen.

### Flow B — Event / Sponsorship (Stripe-hosted Checkout Session, Central Payment)

1. `EventPaymentPanel.tsx` loads `GET /v1/events/:eventId/payment-summary` for a live preview (Subtotal/Discount/Fee/Total) — no Invoice created yet.
2. Optional voucher code entered, re-previews with the discount applied.
3. **Pay Now** → `POST /v1/events/:eventId/checkout` → `Invoice` + `Checkout` + Stripe Checkout Session created, returns a hosted `url`.
4. Hard navigation (`window.location.href = url`) to Stripe's page — off-origin, can't be an SPA transition.
5. Stripe redirects back to `/checkout/success?invoiceId=...`.
6. Presence of `?invoiceId` routes to `CentralPaymentStatusClient` instead of the old success screen. It does **not** trust the redirect — it polls `GET /v1/invoices/:invoiceId` every 2s (keyed off `paymentStatus`, not `status`) until a terminal state, showing a "still confirming" message after 15s if the webhook hasn't landed.
7. Server-side, the `checkout.session.completed` webhook marks the Invoice paid and fires payouts immediately (§2).

Sponsorship checkout is the identical pattern via `ProposalActions.tsx` → `POST /v1/partnerships/:proposalId/checkout`.

---

## 5. Refunds

`RefundSvc` (`src/modules/refund/refund.service.ts`). Triggered by citizen-initiated cancellation (`BookingSvc.cancelWithRefunds`), which resolves the applicable `CancellationPolicy` (template's, else the booked venue's, else the booked service's), computes the refund percent from `CancellationRule`s sorted by `hoursBeforeEvent`, cancels any still-pending Stripe `PaymentIntent`, and creates a `Refund` for anything already paid. `checkEligibility` is the read-only "what would I get back" preview.

**Event cancellation (Central Payment, #264).** `EventCheckoutSvc.cancelEvent` refunds each line separately, at its own Foxer's policy %.

- The % applies to the **whole line**: price + commission + FoxPassport fee + processing fee. A 100% policy returns everything the client paid for it.
- A line never refunds more than what's left on it after earlier refunds, such as an admin's.
- Only the Foxer's share (the price's share of the refund) is clawed back from their payout. The reversal names the Foxer, so an investor's payout on the same line is never the one reversed.
- Stripe keeps its own fee on a refund; FoxPassport absorbs it.
- Refunds that come back `pending` (wallets such as GCash) count toward the total.

`AdminSvc.createItemizedRefund` caps a refund at the line's total on the paid invoice, minus every earlier refund on that line, including the cancellation's. It claws back the Foxer's price share and the EventFoxer's commission share.

**A replaced Supplier (api#922, api#924).** A replacement is on no invoice, so both kinds of refund trace it back to the invoiced line (`replaced-lines.ts`): it counts as that line's charge, plus or minus the difference that was really paid or refunded. A refund is spread over the payments that still hold money, the difference's own payment first, so one itemized refund can be two Stripe refunds. If Stripe refuses one of them, it waits with the failed refunds; if Stripe gives no answer, it stays pending and the refund sweep sends it again. What a refund takes back from the payouts is stored on it and taken once, when it goes through (`line-refund-clawback.ts`), also after a retry. An admin can't refund the line that was replaced, only the one that took its place.

**A cancellation and a refund at the same moment (api#930).** `cancelEvent` claims the Event, works out every line's refund and payout deduction, and records them in one transaction. It locks the bookings, then the lines, then the payments; admin refunds take the same locks in the same order, so whichever comes second counts the first. Stripe is only called after that, by the refund queue, so a crash loses no refund or deduction (the invoice can still say `paid`).

**A failed refund is still owed (api#927).** Its amount stays reserved on its line and its payment, so it can't be refunded anew: it is sent again through Stripe (`retryRefund`) or rejected, which closes it without sending money. A retry first checks that the money hasn't gone back another way (`refund-room.ts`), and looks for the refund at Stripe. Event and sponsorship cancellations send their refunds through the queue too (`refund-outbox.ts`). Until that is done its item takes no new refund (`REFUND_FAILED_BEFORE`). One whose money already went back in another refund can't be sent (`REFUND_ALREADY_COVERED`) and closes at what is left of it, often zero (`close-failed-refund.ts`), so nothing is counted twice. A refund of the same amount that Stripe has and we don't stops the retry (`REFUND_MAYBE_SENT`): an admin checks it in Stripe. A `succeeded` webhook for a refund that is failed or unknown here is checked with Stripe first.

**An admin's refund of a booking (api#939).** `POST /admin/bookings/:id/refund` (`refunds:manage`, `Idempotency-Key` required) refunds an event or venue booking through Stripe. Body: `amount`, `reason` and `for`: `booking` (everyone paid from it gives back the same part of what they still have), `line` with `lineId` (that Supplier and the commission on it), or `platform` (FoxPassport bears it). It never goes past what is left of the payments, or of what the client paid for that item, and is refused while an earlier refund of the booking has failed and is still owed. Payouts are lowered or reversed once Stripe says it went through. A `pending` refund with no Stripe payment can be rejected like a failed one.

**No payment records by hand (api#939).** `POST /payments/create` and `PUT /payments/:id` let an admin mark a payment paid or refunded without money moving. They answer 410 (`MANUAL_PAYMENT_RETIRED`), change nothing, and the attempt is audited.

**No refunds by hand (api#939).** Every refund is sent through Stripe. `POST /admin/refunds/manual` and `POST /admin/refunds/:id/resolve-manual` only recorded money as given back; they answer 410 (`MANUAL_REFUND_RETIRED`), change nothing, and the attempt is audited. Refunds recorded that way before stay as they are and still count toward what can be refunded. A change that gives money back on a booking with no Stripe payment is kept as a `failed` refund, which can't be sent.

**What a paid Supplier still holds (D21).** When Stripe refuses for good to take a refund's part back from a payout that was sent, `GET /admin/supplier-balances` (`payments:read:all`) shows it per person and currency, with each payout behind it. `owed` was refused; `pending` is still tried by the sweep, or waits for an admin to match it. Both are worked out from `PayoutDeduction`, so no second balance can disagree with it. A reversal made in Stripe afterwards pays it off. Nothing is taken from a later payout: that needs an agreement the Supplier signed that allows it (api#945).

Failure handling: `getFailedRefunds`, `getFailureReason` (polls Stripe for the real reason), `retryRefund`. `refund.updated` webhooks (`failed`/`succeeded`) route through the **old** flow's dispatcher — both systems share one Stripe account, so a Central-Payment-originated refund still needs to arrive as this same event type.

---

## 6. Disputes

Two mechanisms, not equivalent:

1. **Booking-level dispute** — the booker reports a dispute (`AssetBookingSvc.dispute`/`ServiceBookingSvc.dispute`), moving status to `disputed`. This is what actually blocks a payout: it keeps the booking from ever reaching `completed`, which is the trigger `PayoutSvc` waits for.
2. **Refund dispute queue** — `AdminSvc.getDisputes` reads disputed `Refund` rows; an admin approves (retries the refund) or rejects.

3. **Chargebacks** (api#363) — the client's bank takes the money back. Stripe pulls the disputed amount and its fee from the platform balance at once, whoever was already paid out. `charge.dispute.created`/`.updated`/`.closed` → `PaymentDisputeSvc.recordFromStripe` keeps one `PaymentDispute` row per Stripe dispute (linked to the `Payment` by PaymentIntent, with the evidence deadline). Admins list them with `GET /v1/admin/payment-disputes` (`disputes:resolve`) and respond in the Stripe dashboard. Nothing is clawed back automatically. Admins record who was responsible with `POST /v1/admin/payment-disputes/:id/assessments` (api#1003); every assessment is kept, the newest stands, and none moves money.

**Resolution (Oct 2026):** `AdminSvc.resolveAssetBookingDispute` and `AdminSvc.resolveServiceBookingDispute` now explicitly invoke `PayoutSvc.createPayoutsForAssetBooking` / `PayoutSvc.createPayoutsForServiceBooking` when the admin resolves the dispute with status `completed` (in the provider's favor), guaranteeing payouts are unblocked and created.

---

## 7. Vouchers

`Promotion` (the discount rule — percentage/fixed, min subtotal, max discount, usage limits, active window) + `Voucher` (one redeemable code per Promotion) + `VoucherRedemption` (one redemption, unique per invoice). Pure discount mechanism — no wallet/credit system exists anywhere in the schema; a discount only ever reduces what's owed on that one invoice.

Validated and priced by `PricingSvc.validateAndCalculateVoucher` — active window, min subtotal, transaction-type/category match, both global and per-user usage limits. The `VoucherRedemption` row is only created inside `WebhookSvc.handlePaymentSuccess`, gated on the invoice's discount snapshot — an abandoned or failed checkout never redeems the voucher. Central Payment / Event checkout only; sponsorship checkout accepts a `voucherCode` server-side but has no voucher UI wired up on the frontend.

---

## Tokens and voice packages

Not refundable once bought (owner, 31 Dec 2026), but the payment can still be undone: a refund the law asks for, a card used without permission, a chargeback. `WalletReversalSvc` then takes back what is unspent. It reads the payment's whole state from Stripe on `charge.refunded`, a failed refund and every `charge.dispute.*`, so events may repeat or come out of order.

- A part refund takes back that part, rounded up.
- An open or lost chargeback takes it back; a won one returns it; an inquiry (`warning_*`) does nothing.
- Earned Tokens and later top-ups are never used to cover it. What was already spent stays on the purchase (`reversedUnits - takenBackUnits`) and is logged as `[PAYMENT-ATTENTION]`.
- FoxPassport bears what was spent (owner, D19). `WalletLoss` keeps it in pesos: rows are only added, one for each change, so a won chargeback adds a negative one. Admins read it with `GET /admin/wallet-losses`.
- `GET /admin/payment-disputes` flags a chargeback when its payer has another one that wasn't won (`repeated`), or when the Tokens were already spent (`spent_before_dispute`). `?review=true` lists the flagged ones nobody assessed yet. A flag blocks nobody.

## What Stripe charges us

`StripeEntry` is our copy of every movement of the Stripe balance, taken from Stripe every hour (`jobs/stripe-ledger.job.ts`) and never changed. It keeps what the customer paid, what that settled at, the rate, and the cost by kind: processing, conversion, payout, dispute, other (owner, D20). It only reads from Stripe.

- `GET /admin/stripe-costs?from=&to=` adds the costs up, per currency Stripe settled in.
- `GET /admin/stripe-mismatches` lists payments and payouts that are missing on one side or differ in amount. The last 3 hours are left out, as they may not be copied yet.

## Summary of gaps worth someone's attention

1. **`EventTemplate.platformFeePct` is write-only** — _(Superseded Nov 2026)_ Event fees now come from `event_item` fee rules per category (§1a); the template column is deprecated.
2. **Client-suppliable `totalAmount` on direct venue bookings** — the one place in the system where "never trust the client's price" isn't enforced. (§1b)
3. **Central Payment never charges Host Markup.** _(Resolved Nov 2026, #264)_ Event checkout charges every line's commission. (§1c)
4. **Central Payment pays out immediately on payment success** — _(Resolved for Events)_ Event lines are paid at `completed`; only sponsorships still pay on payment success (#264 Q8). (§2)
5. **The `lockedAt`/`releasedAt`/`stripeTransferId` escrow fields on `Event*Transaction` are dead code.** Don't design against them; `Payout.status` is the real state machine. (§2)
6. **Admin dispute resolution can silently skip the payout trigger** — _(Resolved Oct 2026)_ Admin dispute resolution services now invoke `PayoutSvc` directly on `completed` resolutions. (§6)
7. **A matched (`approved`) venue row is never charged at Event checkout** (it only invoices `pending` venue rows) but is still paid out at `completed`. Predates #264; open question. (§1c, §2)
8. **Payouts that could never arrive** — _(Resolved Nov 2026, api#363)_ Connect events were refused (one webhook secret), transfers drew on the available balance, and a `failed` payout was never retried. See "Sending a transfer" (§2) and "Two signing secrets" (§3).
9. **A Foxer can be put on an Event before setting up Stripe.** Their payout then waits as `not_onboarded` until they do. Whether to require onboarding first is an owner decision. (§2)
10. **Suppliers outside Stripe Connect's countries can't be paid.** Checked on 31 Dec 2026 in test mode: our platform account is in the US, payments in pesos settle in dollars, and a transfer in pesos is refused. `PAYOUTS_IN_SETTLED_CURRENCY=1` (§2) sends dollars instead, for Suppliers in countries Connect reaches; the Philippines isn't one. Event checkout bills pesos only and refuses a booking priced in another currency. Accounts are created in the platform account's country (or `STRIPE_CONNECT_ACCOUNT_COUNTRY`). The payout provider for the other countries isn't chosen.

See `PRICING-ADMINISTRATION-PRODUCT.md` for the product-management position on gaps 1 and 3 above (platform fee and voucher/promotion configuration) — it treats "the schema supports it" and "an administrator can operate it" as two different completion states, and sets Platform Fee Administration as Priority 1 for closing the gap.
