import type { FeePolicyVersion } from "@prisma/client";
import { AppError } from "../../utils/errors";
import FeePolicyRepo from "./fee-policy.repository";

/**
 * Which fees an ordinary booking pays. There are two policies, and a price is
 * worked out under exactly one of them:
 *
 * - `legacy`: the separate fees of `PlatformFeeConfig` (a FoxPassport fee for
 *   each kind of booking, and a processing fee on Events).
 * - `unified`: one FoxPassport service fee for every booking. There is no
 *   processing fee and no fee rule is read, so nothing can be charged twice.
 *
 * Sponsorships and Token purchases have their own fees under both.
 */
export const FEE_SCOPES = ["event", "venue", "asset", "service"] as const;
/** `event` is every line of an Event or package; the others are booked alone. */
export type FeeScope = (typeof FEE_SCOPES)[number];

export const SERVICE_FEE_NAME = "FoxPassport service fee";

export type FeePolicy =
  | { mode: "legacy" }
  | {
      mode: "unified";
      id: string;
      version: number;
      percentage: number;
      /** Empty unless the policy turned its own rates per kind on. */
      overrides: Partial<Record<FeeScope, number>>;
    };

export const LEGACY: FeePolicy = { mode: "legacy" };

export function toPolicy(row: FeePolicyVersion | null): FeePolicy {
  if (!row || row.mode === "legacy" || row.percentage == null) return LEGACY;
  const overrides: Partial<Record<FeeScope, number>> = {};
  if (row.overridesEnabled) {
    for (const scope of FEE_SCOPES) {
      const rate = row[`${scope}Percentage`];
      if (rate != null) overrides[scope] = rate.toNumber();
    }
  }
  return {
    mode: "unified",
    id: row.id,
    version: row.version,
    percentage: row.percentage.toNumber(),
    overrides,
  };
}

/** The service fee for one kind of booking, in percent. */
export const serviceFeePercent = (
  policy: Extract<FeePolicy, { mode: "unified" }>,
  scope: FeeScope,
) => policy.overrides[scope] ?? policy.percentage;

/** What a booking stores to keep its policy: null for the older fees. */
export const policyIdOf = (policy: FeePolicy) =>
  policy.mode === "unified" ? policy.id : null;

/**
 * The policy to price with. Without `bookedUnder` it is the one in force now,
 * for something new. For a booking that exists, pass its `feePolicyId`: null is
 * the older fees, whatever is in force today.
 */
export async function loadFeePolicy(
  bookedUnder?: string | null,
): Promise<FeePolicy> {
  if (bookedUnder === undefined) return toPolicy(await FeePolicyRepo.current());
  if (bookedUnder === null) return LEGACY;
  const row = await FeePolicyRepo.findById(bookedUnder);
  if (!row?.activatedAt) {
    throw new AppError(
      "This booking's fee policy can't be found, so it can't be priced.",
      500,
      "FEE_POLICY_MISSING",
    );
  }
  return toPolicy(row);
}
