# An Investor is a Provider Foxer that also funds

**Status: accepted (2026-12-01, Luwijiiiiiiii, api#537).** Supersedes
[ADR 0012](0012-investor-stays-its-own-role.md).

## Context

ADR 0012 kept Investor as its own role, shown under Provider only in the
interface. The team's Partners role model proposal (2026-11-27) asks for more:
Investors supply anything an event needs, cash or services, so an Investor
should be able to do everything a Provider does, and list in every specialty.
It also asks that Venue Foxers and Event Foxers can't be Investors, so the
people receiving investment aren't the ones investing.

Permissions come from RoleTypes, never from specialties (ADR 0005, ADR 0012).
About 59 places in `src/` check `providerFoxer` by name (search, bids,
leaderboards, specialties, profiles), so granting Provider permissions to
`investor` alone would leave Investors invisible in all of them.

## Decision

- **An Investor holds both `investor` and `providerFoxer`.** The account keeps
  `investor` for what only Investors do (`partnership:propose`, registering
  investments) and gets everything else from `providerFoxer`, through the same
  checks every Provider passes.
- **Becoming an Investor needs Provider first.** An Investor application is
  refused unless the account already holds `providerFoxer`, so Provider vetting
  (IDs, NBI, TIN, BIR, specialties) is reused rather than copied into the
  Investor form.
- **Existing Investors** were given `providerFoxer` by migration
  `20261201110000_investor_is_provider`.
- **An Investor can't also be a Venue Foxer or Event Foxer**, either way round.
  Applying, admin role edits and becoming a host refuse a change that creates
  the mix. Accounts that already held both keep them until the team settles
  them.
- **Enforcement:** `src/utils/partner-role-rules.ts` for all role writes; the
  database holds rule 1 as `users_investor_is_provider`. Rule 2 gets a
  database constraint only once no account mixes them, because a CHECK
  constraint is applied to every update of a row.

## Considered and rejected

- **Inherit Provider permissions in `can()` only** (a parent map from
  `investor` to `providerFoxer`). No migration, but a second way of granting
  permissions, and every role-name check would have to learn about Investors.
- **Copy the Provider documents into the Investor application.** One form, but
  two places to keep the same checks.
- **Approve Investor without Provider checks.** Full Provider rights without
  the vetting every other Provider passes.

## Consequences

- Investors appear wherever Providers do: search, bids, leaderboards,
  specialty badges and the Provider workspace in every client, with no client
  change.
- Revoking Provider from an Investor is refused; remove Investor first.
- Owner consent before a revenue share (api#537 phase 1) is independent of this
  and stays in force.
