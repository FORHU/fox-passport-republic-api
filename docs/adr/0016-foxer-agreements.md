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
   Both sides must sign within 30 days of sending (`SIGNING_DEADLINE_DAYS`);
   an hourly job closes what ran out. Until it is countersigned, the Foxer can
   take an acceptance back, which declines the agreement. When one becomes
   active, the person's other open agreements for the role are withdrawn, so
   an old acceptance can't be used later.
3. **Terms are copied onto the agreement**, checked against the version's
   definition, with money and percentages as decimal strings. A later template,
   fee rule or profile change can't alter what someone already signed. The
   text is not copied: an agreement points to a version that can't change.
4. **A signature holds a SHA-256** of the text, terms, dates, the person's
   id and name, and the agreement id, as JSON with sorted keys
   (`agreement.content.ts`). The Foxer sends back the hash they were shown, and a different one is refused. The
   shape has a `format` number: a new shape gets a new number, and the old one
   is kept so old hashes can still be checked. The name is the account's when
   the agreement is sent; if it differs at acceptance, that is refused.
5. **Postgres enforces it too.** Triggers refuse changes to published
   versions, sent agreements, signatures and events, illegal state changes,
   an active agreement without both signatures, a signature that doesn't match
   its agreement, and a template or previous agreement that isn't for the same
   role and person. They stop bugs and mistakes, not whoever administers the
   database, who can disable a trigger.
6. **No foreign keys to `users`.** Agreements outlive the account and never
   block its deletion, as `AuditLog` does. A signature keeps the name used at
   signing, and the request's IP address and browser as sessions do, because
   the account's own name is scrubbed. A deleted account's open agreement
   can't be countersigned.
7. **An amendment or renewal is a new agreement** that names the one it
   replaces. Countersigning it supersedes the old one in the same transaction,
   so it can't be countersigned before its effective date.
8. **Two permissions:** `agreements:manage` and `agreements:countersign`. The
   admin role holds both for now. Nobody acts for the company on their
   own agreement: preparing, sending, withdrawing, terminating and
   countersigning are refused and audited.
9. **Publishing needs the role's required clauses and terms.** Only the Event
   Foxer's are decided, so no other role can be published yet.
10. **A version retired after sending can still be countersigned.** Both sides
    sign the text that was sent, and the hash covers it. Refusing would undo
    every open agreement and amendment at each new publish. The signing
    deadline limits how old the text can be, and an admin can withdraw it.
    Sending on a retired version is refused.

## Disputes (api#946, owner 2026-12-29)

- Either side of a signed agreement can open one, about a category and, if it
  is about one, a booking the Foxer is paid for.
- One open dispute for each booking and category, also after a renewal, or for
  each agreement and category when no booking is named. No limit otherwise.
- Whoever opened it can't decide it. A CHECK refuses that as well as the API.
- While one about a booking is open, that Foxer's payouts for it wait
  (`agreement_disputed`, ADR 0017). Nobody else's do.
- Its history is permanent: opening, evidence, decision, and the refund or
  payout made because of it. Recording an adjustment moves no money. Evidence
  is text for now, without files.

## How later phases attach

- **Ledger (api#945):** a transaction stores the `agreements.id` it was made
  under. That one id gives the version and the terms, for good. A superseded
  or expired agreement is still there for older bookings.
- **PDF:** made from the same document the hash covers, never from live data.
- **Restricting commercial activity:** read `status = active` with
  `effectiveAt` and `expiresAt`. An agreement can be active before its
  effective date, and stays active until the hourly job after its end date.

## Consequences

- **Check the IP address before relying on it as evidence.** It is `req.ip`,
  which can be the web server's address when the request comes through the web
  app's proxy. This has to be tested on dev first.
- A migration that backfills a column on these tables must disable the trigger
  around the backfill.
- Tests delete their rows through `tests/helpers/agreement-cleanup.ts`, which
  needs a superuser. A plain `deleteMany` fails.
- A version with a `[TO BE DECIDED: ...]` or the draft mark can't be
  published, and an agreement whose text terms hold one can't be prepared or sent.
