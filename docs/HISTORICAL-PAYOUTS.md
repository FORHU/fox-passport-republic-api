# Payouts for bookings that already ended

Before the payout rule (ADR 0006, ADR 0018) reaches production, somebody has to
look at the bookings that ended before it. They could all become payable at
once (api#984, Owner's decision D14). This is the procedure. No step pays real
money.

## What keeps them from being paid by accident

- Nothing completes by itself until `AUTO_COMPLETE_BOOKINGS_ENDING_FROM` is set.
  Set it to the release date or later, so older bookings stay out of the hourly
  jobs. Never set it to an earlier date to "catch up".
- This does **not** cover payouts that are already recorded as `pending`. The
  payout sweep sends each one as soon as nothing holds it. The report lists them
  as `payoutsWaitingAlready` and `payoutsSentNextSweep`; read those two before
  a release.
- A person can still complete an old booking by hand, which pays it.

## Procedure

1. **Report.** Get the Owner's approval for read-only access to the real
   records, or for a copy of them. Then run:

   ```
   pnpm exec tsx tools/report-historical-payouts.ts \
     --expect-host=<host:port> --expect-db=<name> --json > report.json
   ```

   PostgreSQL refuses writes on its connection. On a database that isn't local
   the tool also refuses a login that could write: use a read-only account. The
   database needs the same migrations as this code, so run it on a private copy
   when production is behind. Keep the file private and out of Git: it holds
   ids and amounts for real people.

   `summary.confirmed` is what is due with nothing in doubt;
   `needsInvestigation` is due but flagged. `exposureByCurrency` is the most
   that could leave, waiting payouts included. `history` covers every booking
   ever paid for: refunded, cancelled, settled and disputed ones, possible
   duplicate payouts, and records that don't add up. Demo accounts are left out
   of `history`.

2. **Reconcile.** Compare `received` and `refunded` with Stripe for every
   booking to be approved. The report reads only our own database, so it can't
   see a payment, refund or chargeback that was never recorded here.

   | Flag                        | Meaning                                              |
   | --------------------------- | ---------------------------------------------------- |
   | `NO_PAYMENT_FOUND`          | No recorded payment. Never settled by the tool.      |
   | `SEEDED`                    | Demo data. Never settled.                            |
   | `PAYS_MORE_THAN_RECEIVED`   | More than we kept after refunds. Never settled.      |
   | `PAYOUT_ALREADY_RECORDED`   | A payout exists for one of its lines. Never settled. |
   | `REFUNDED`                  | Partly refunded. Check that the amounts are right.   |
   | `PROVIDER_CANT_BE_PAID_YET` | Stripe onboarding isn't finished; the payout waits.  |
   | `PROVIDER_ON_HOLD`          | An admin holds this provider's payouts; it waits.    |

   `waitsFor` says what stops a booking now, such as an open dispute.
   `investorsByCurrency` is the part that goes to investors.

3. **Approve.** The Owner approves a list. Leave only those bookings in
   `bookings` in a copy of the report, and change nothing else in it.

4. **Rehearse** on an isolated copy with a Stripe **test** key. Without
   `--apply` the tool only checks the list.

   ```
   pnpm exec tsx tools/settle-approved-bookings.ts --approved=approved.json \
     --expect-host=<host:port> --expect-db=<name> [--apply]
   ```

   It skips a booking whose amounts, payees or state changed since the report,
   and running it again pays nobody twice.

5. **Settle for real.** Not possible with this tool as it is: it refuses any key
   that isn't a test key. It needs the Owner's written approval of the exact
   list, and a separate reviewed change. Start with one booking, and check it
   in Stripe before the rest.
