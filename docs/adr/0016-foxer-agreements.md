# Foxer agreements are signed records: snapshotted, hashed and locked by the database

**Status: proposed (2026-12-28, api#942, epic api#941); built for phase 1, awaiting
the owner's review.**
The legal text is a draft and needs review by a Philippine lawyer.

## Context

Foxers run events, Suppliers, investors and money, with no contract with
FoxPassport. The owner asked for one agreement for each Foxer role, signed
electronically by the Foxer and by an admin for the company. Phase 1 is the
database and the API. It gates nothing: no role, booking or payout reads an
agreement yet.

## Decision

1. **Five tables** (`prisma/schema/agreement.prisma`): a template for each
   role, its versions (text and a definition of the commercial terms), the
   agreements, their signatures, and an event for every state change. The
   existing `public-agreement` module is something else: a venue owner
   agreeing to one event going public.
2. **States:** draft, awaiting_acceptance, awaiting_countersignature, active,
   then expired, terminated or superseded; or declined or withdrawn before it
   is active. A change locks the row and only applies from the expected state.
   One active agreement for each person and role is a partial unique index.
3. **Terms are copied onto the agreement**, checked against the version's
   definition, with money and percentages as decimal strings. A later template,
   fee rule or profile change can't alter what someone already signed. The
   text is not copied: an agreement points to a version that can't change.
4. **A signature holds a SHA-256** of the text, terms, dates, person and
   agreement id, as JSON with sorted keys (`agreement.content.ts`). The Foxer
   sends back the hash they were shown, and a different one is refused. The
   shape has a `format` number: a new shape gets a new number, and the old one
   is kept so old hashes can still be checked.
5. **Postgres enforces it too.** Triggers refuse changes to published
   versions, sent agreements, signatures and events, illegal state changes,
   and an active agreement without both signatures. They stop bugs and
   mistakes, not whoever administers the database, who can disable a trigger.
6. **No foreign keys to `users`.** Agreements outlive the account and never
   block its deletion, as `AuditLog` does. A signature keeps the name used at
   signing, and the request's IP address and browser as sessions do, because
   the account's own name is scrubbed. A deleted account's open agreement
   can't be countersigned.
7. **An amendment or renewal is a new agreement** that names the one it
   replaces. Countersigning it supersedes the old one in the same transaction,
   so it can't be countersigned before its effective date.
8. **Two permissions:** `agreements:manage` and `agreements:countersign`. The
   admin role holds both for now. Nobody countersigns their own agreement.

## How later phases attach

- **Ledger (api#945):** a transaction stores the `agreements.id` it was made
  under. That one id gives the version and the terms, for good. A superseded
  or expired agreement is still there for older bookings.
- **PDF:** made from the same document the hash covers, never from live data.
- **Restricting commercial activity:** read `status = active` with
  `effectiveAt` and `expiresAt`. An agreement can be active before its
  effective date, and stays active until the hourly job after its end date.

## Consequences

- A migration that backfills a column on these tables must disable the trigger
  around the backfill.
- Tests delete their rows through `tests/helpers/agreement-cleanup.ts`, which
  needs a superuser. A plain `deleteMany` fails.
- A version with a `[TO BE DECIDED: ...]` or the draft mark can't be published.
