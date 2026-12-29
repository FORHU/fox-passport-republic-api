/**
 * For suites about how a payout is sent, whose payouts are for no real booking:
 * each may be sent now. When a real one may be is
 * payout.protection-period.integration.test.ts.
 */
export default class PayoutEligibleNow {
  static async of() {
    return { eligibleAt: null, delay: null };
  }
}
