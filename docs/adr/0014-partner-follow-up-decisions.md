# Partner follow-ups: Investor applications, withdrawing a revenue share, Coordinator applications

**Status: accepted (2026-12-09, rmValdez, api#537).** Builds on
[ADR 0013](0013-investor-is-a-provider.md) and owner consent (api#537 phase 1).

## Context

Three questions were left open after api#537's phases 1–4:

1. Which fields an Investor application requires.
2. Whether an owner can stop a revenue share they accepted. Today a Venue's
   Mayor or an Event's Owner can accept or decline a pending share; once
   accepted, it is paid on every later booking with no way to end it. The
   split is decided when a booking reaches `completed`, from the shares
   accepted at that moment (`PayoutSvc.resolveInvestorSplit`).
3. Whether only existing Providers may apply as Event Coordinator.

## Decision

1. **Investor application fields stay as they are.** An investment amount and
   at least one interest are required; company name and proof of funds stay
   optional. Admins review every application by hand. Proof of funds can
   become required later, when due diligence must be stricter.
2. **An owner may withdraw an accepted revenue share with 30 days' notice**
   (to build: api#630).
   - Who: the same person who may accept or decline it.
   - The effective end date is the moment of withdrawal plus 30 days. It is
     stored on the investment and shown to both sides.
   - During the notice period the share is paid as before.
   - No booking that qualifies on or after the effective end date gets the
     share. A booking qualifies when it is paid, so a booking paid before
     the end date keeps the share even if it completes later.
   - Bookings already paid keep the split they were paid with; nothing is
     recalculated or taken back.
   - The investor is notified when the withdrawal is made (with the end
     date) and when it takes effect.
   - Until api#630 is built and tested, payout behaviour does not change.
   - **Amended 2026-12-12 (api#723):** the notice applies to both sides. An
     investor who cancels an accepted share starts the same 30-day notice,
     and the owner is told. A share can't be withdrawn twice, and while it
     is in force it can't be archived or deleted. A pending or unaccepted
     share can still be declined or withdrawn at once. An earlier end by
     mutual consent is a proposal only: it needs its own design before it
     is built.
   - **Amended 2026-12-12 (api#723, DEC-007):** an owner can't accept a
     share that would bring the shares in force on one Venue or Event above
     100%. Shares in their notice period still count. The check runs in one
     transaction with the target locked, so two acceptances at once can't
     both pass. There is no priority order between investors, and accepted
     shares are never reduced to fit.
3. **Only an existing Provider Foxer may apply as Event Coordinator.** This
   is already how the API works (`role-request.service.ts`: anyone else is
   told to apply as a Provider and pick the `event_coordinators` specialty).

## Considered and rejected

- **Require proof of funds now.** Stronger checks, but more friction before
  launch while every application is reviewed by hand anyway.
- **No withdrawal: a share ends only with the investment.** Simplest, but it
  binds owners indefinitely.
- **Withdrawal by admins only.** Keeps disputes central, but owners would
  still have no way out of a share on their own Venue or Event.

## Consequences

- api#630 adds withdrawal fields to `PartnerInvestment`, an owner-only
  endpoint, a payment-time check in `resolveInvestorSplit`, notifications,
  and tests.
- The Partners app needs a withdraw action next to accept and decline.
- Open: whether an owner can cancel a withdrawal during the notice period.
