# Booking methods and lifecycle: decisions before the migration

**Status: accepted as decisions only (2026-12-12, rmValdez).** This records
answers to the open questions of the booking-architecture proposal
(revision 3, 2026-12-08). It does **not** authorize the booking-architecture
migration. Each phase still needs its own approval, issues and tests. Until
then the current behaviour stays as it is.

## Context

The proposal compared the booking methods and states in API, web and mobile
`staging`. It kept the current architecture as the baseline: event bookings,
item bookings (Service/Gear) and the legacy match domain. It found three
things that needed decisions:

- "Completed" means different things. For an event booking it means checked
  in; for an item booking it means delivered.
- Refunds and disputes are mixed into booking states. The event `disputed`
  state is never set.
- Some proposed methods (paid admission, Experience, `VenuePackage`) and the
  legacy `/matches` flow have no agreed rules.

## Decision

1. **Money states stay in the money lifecycle.** Refunds and disputes are
   payment states, not booking-fulfilment states. Financial states must
   still enforce the operational restrictions they need. For example, a
   refunded booking can't be admitted or earn rewards.
2. **"Completed" is split by kind.** Event bookings end as **Attended**;
   item bookings end as **Fulfilled**, where that applies.
3. **Paid admission** (ticketed events):
   - An **attendee name is required** for each issued admission ticket.
   - Only **authorized Event Foxers** may create ticketed events.
   - The **existing booking platform fee** structure applies at first.
   - The current rules for valid payment, ticket ownership, cancellation,
     refunds and admission eligibility are kept. Tickets activate only after
     valid payment; a confirmed zero-cost booking is the approved exception.
4. **Experiences at a private Place** are limited to **private or
   invitation-only sessions**. They are never publicly bookable by strangers.
5. **Legacy open matches** that are eligible **expire with appropriate
   notice**, and their history is preserved. Paid, financially committed or
   otherwise active obligations are **not** expired without a separate
   migration decision. Legacy `/matches` stays until its dependencies are
   migrated and verified.
6. **`VenuePackage` is removed only if dependency analysis confirms it is
   unused.** Check the API, web, mobile, database records and existing
   migrations before removing it.
7. **Item bookings refunded after completion** don't reverse their payout
   today. This is tracked as its own issue (api#702). It must be investigated
   against the financial lifecycle, transfer reversals, insufficient
   balances, ledger consistency and idempotency.
8. **Production payout counts** (per category and source domain) are needed
   before any change to payout categories. Only an authorized infrastructure
   or database administrator runs that read-only count, and reports
   aggregate numbers only. Production data is not modified.

Direction kept from the review of 2026-12-08: the methods are Admission,
Reservation, Experience and Package (provisional), and Request is a
workflow. Booking tables are not merged; the lifecycle is standardized first.

## Consequences

- No code changes follow from this ADR alone. The shared lifecycle contract
  comes next, then one issue per phase.
- api#702 tracks the payout-reversal gap separately from the migration.
- Unlisted and Deposit stay proposals until their rules are documented.
