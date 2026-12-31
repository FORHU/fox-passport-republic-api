import PlatformFeeConfigRepo from "./platform-fee-config.repository";
import {
  recordChange,
  listAuditForTarget,
  type AuditActor,
} from "../audit/audit.service";
import PricingSvc from "../pricing/pricing.service";
import { badRequest, conflict, notFound } from "../../utils/errors";
import { END_BEFORE_START_MESSAGE } from "../../utils/validation";
import { PLATFORM_FEE_PERCENT, PROCESSING_FEE_PERCENT } from "../../config";
import {
  loadFeePolicy,
  SERVICE_FEE_NAME,
  serviceFeePercent,
  type FeeScope,
} from "../fee-policy/fee-policy";
import {
  EVENT_ITEM_TRANSACTION_TYPE,
  EVENT_PROCESSING_TRANSACTION_TYPE,
  EVENT_ITEM_TYPES,
  eventItemRuleProblem,
} from "../pricing/event-item-fee";

/**
 * Not a Prisma enum — `PlatformFeeConfig.transactionType` is a free string.
 * `event` and `sponsorship` are what the `PricingSvc.resolvePricingRule`
 * callers pass (`event-checkout.service.ts`, `partnership-checkout.service.ts`).
 * `event_item` is read only by `PricingSvc.resolveEventItemFeeRates`, which
 * ignores every other type, including rules with none. Extend this list
 * alongside any new caller that introduces a new transaction source.
 */
export const KNOWN_TRANSACTION_TYPES = [
  "event",
  "sponsorship",
  // FoxPassport fee on each Foxer line of an Event (#264). Its category is the
  // item type and its subcategory the listing's category; see event-item-fee.ts.
  EVENT_ITEM_TRANSACTION_TYPE,
  // The processing fee on the same lines.
  EVENT_PROCESSING_TRANSACTION_TYPE,
  // FoxPassport's fee on a venue, gear or a service booked on its own.
  "venue",
  "asset",
  "service",
] as const;

/** Types with one rate: a category on their rule would never match. */
const SINGLE_RATE_TYPES: readonly string[] = [
  EVENT_PROCESSING_TRANSACTION_TYPE,
  "venue",
  "asset",
  "service",
];

/** The rates an admin sets on the fee settings, each its own type of rule. */
export const FEE_SETTINGS = {
  [EVENT_ITEM_TRANSACTION_TYPE]: "Event items",
  [EVENT_PROCESSING_TRANSACTION_TYPE]: "Event processing fee",
  venue: "Venues booked directly",
  asset: "Gear booked directly",
  service: "Services booked directly",
  sponsorship: "Sponsorships",
} as const;
export type FeeSettingKey = keyof typeof FEE_SETTINGS;
export const FEE_SETTING_KEYS = Object.keys(FEE_SETTINGS) as FeeSettingKey[];

/**
 * The rules the one service fee replaces, and the kind of booking each is for.
 * A processing fee has no rate of its own there: it is inside the service fee.
 */
const REPLACED_BY_SERVICE_FEE: Record<string, FeeScope | null> = {
  event: "event",
  [EVENT_ITEM_TRANSACTION_TYPE]: "event",
  [EVENT_PROCESSING_TRANSACTION_TYPE]: null,
  venue: "venue",
  asset: "asset",
  service: "service",
};
const isReplaced = (type?: string | null) =>
  !!type && type in REPLACED_BY_SERVICE_FEE;

/**
 * Under the one service fee these rules only price what is added to a booking
 * made before it, at the fees that booking agreed to, so they stay as they are.
 */
async function assertRuleCanChange(...types: (string | null | undefined)[]) {
  if (!types.some(isReplaced)) return;
  if ((await loadFeePolicy()).mode === "legacy") return;
  throw conflict(
    "The FoxPassport service fee is in force, so this fee only covers older bookings and can't be changed. Change the service fee instead.",
    "FEE_POLICY_UNIFIED",
  );
}

/** What applies when no rule does; Event items have no such fallback. */
const defaultPercent = (key: FeeSettingKey): number | null =>
  key === EVENT_ITEM_TRANSACTION_TYPE
    ? null
    : key === EVENT_PROCESSING_TRANSACTION_TYPE
      ? PROCESSING_FEE_PERCENT
      : PLATFORM_FEE_PERCENT;

/**
 * The categories an `event`/`sponsorship` rule can name: `EventCategory`
 * values, which is what their `resolvePricingRule` callers pass.
 */
export const KNOWN_CATEGORIES = [
  "corporate",
  "birthday",
  "wedding",
  "social",
  "other",
] as const;

/** Every category a rule can name: Event categories, or Event line item types. */
export const ALL_RULE_CATEGORIES = [
  ...KNOWN_CATEGORIES,
  ...EVENT_ITEM_TYPES,
] as const;

interface FeeRuleInput {
  name: string;
  transactionType?: string | null;
  category?: string | null;
  subcategory?: string | null;
  percentage?: number | null;
  fixedAmount?: number | null;
  currency?: string;
  priority?: number;
  effectiveFrom?: Date;
  effectiveUntil?: Date | null;
}

function assertValidRule(data: FeeRuleInput) {
  if (!data.name?.trim()) throw badRequest("Enter a name for the fee rule.");
  if (data.percentage == null && data.fixedAmount == null) {
    throw badRequest("Add a percentage, a fixed amount, or both.");
  }
  if (
    data.effectiveFrom &&
    data.effectiveUntil &&
    data.effectiveUntil <= data.effectiveFrom
  ) {
    throw badRequest(END_BEFORE_START_MESSAGE);
  }
  if (SINGLE_RATE_TYPES.includes(data.transactionType ?? "")) {
    if (data.category || data.subcategory) {
      throw badRequest(
        "This fee has one rate. Remove the category and subcategory.",
      );
    }
    if (data.percentage == null) throw badRequest("Enter a percentage.");
    if (
      data.transactionType === EVENT_PROCESSING_TRANSACTION_TYPE &&
      data.fixedAmount != null
    ) {
      throw badRequest(
        "The processing fee is a percentage only. Remove the fixed amount.",
      );
    }
  }
  const eventItemProblem = eventItemRuleProblem(data);
  if (eventItemProblem) throw badRequest(eventItemProblem);
  // An Event line item type only means something on an `event_item` rule; on
  // any other rule it would never match a real caller.
  if (
    data.transactionType !== EVENT_ITEM_TRANSACTION_TYPE &&
    data.category != null &&
    (EVENT_ITEM_TYPES as readonly string[]).includes(data.category)
  ) {
    throw badRequest(
      `The category "${data.category}" is an Event line item type. Set the transaction type to "${EVENT_ITEM_TRANSACTION_TYPE}".`,
    );
  }
}

// Prisma's `Decimal` serializes to a string over JSON by default — every
// other money-decimal field in this codebase that reaches the client goes
// through an explicit `.toNumber()` first (see e.g. `service.controller.ts`
// price handling); this does the same so the frontend can type these as
// plain `number`, not `number | string`.
function toApi<
  T extends {
    percentage: { toNumber(): number } | null;
    fixedAmount: { toNumber(): number } | null;
  },
>(rule: T) {
  return {
    ...rule,
    percentage: rule.percentage?.toNumber() ?? null,
    fixedAmount: rule.fixedAmount?.toNumber() ?? null,
  };
}

export default class PlatformFeeConfigSvc {
  static async getAll(includeInactive: boolean) {
    const rules = await PlatformFeeConfigRepo.findAll(includeInactive);
    return rules.map(toApi);
  }

  static async getById(id: string) {
    const rule = await PlatformFeeConfigRepo.findById(id);
    if (!rule) throw notFound("Fee rule");
    return toApi(rule);
  }

  static async create(data: FeeRuleInput, actor?: AuditActor) {
    assertValidRule(data);
    await assertRuleCanChange(data.transactionType);
    const rule = await PlatformFeeConfigRepo.create({
      ...data,
      name: data.name.trim(),
    });
    const current = toApi(rule);
    await recordChange(actor, "feeRule.create", rule.id, { current });
    return current;
  }

  static async update(
    id: string,
    data: Partial<FeeRuleInput>,
    actor?: AuditActor,
  ) {
    const existing = await PlatformFeeConfigRepo.findById(id);
    if (!existing) throw notFound("Fee rule");

    // Validate the merged shape, not just the patch — an update that only
    // sends `effectiveUntil` must still be checked against the existing
    // `effectiveFrom`, and clearing both fee fields must still be caught.
    const merged: FeeRuleInput = {
      name: data.name ?? existing.name,
      transactionType:
        data.transactionType !== undefined
          ? data.transactionType
          : existing.transactionType,
      category: data.category !== undefined ? data.category : existing.category,
      subcategory:
        data.subcategory !== undefined
          ? data.subcategory
          : existing.subcategory,
      percentage:
        data.percentage !== undefined
          ? data.percentage
          : existing.percentage?.toNumber(),
      fixedAmount:
        data.fixedAmount !== undefined
          ? data.fixedAmount
          : existing.fixedAmount?.toNumber(),
      effectiveFrom: data.effectiveFrom ?? existing.effectiveFrom,
      effectiveUntil:
        data.effectiveUntil !== undefined
          ? data.effectiveUntil
          : existing.effectiveUntil,
    };
    assertValidRule(merged);
    await assertRuleCanChange(existing.transactionType, merged.transactionType);

    const rule = await PlatformFeeConfigRepo.update(id, {
      ...data,
      name: data.name?.trim(),
    });
    const current = toApi(rule);
    await recordChange(actor, "feeRule.update", id, {
      previous: toApi(existing),
      current,
    });
    return current;
  }

  static async remove(id: string, actor?: AuditActor) {
    const existing = await PlatformFeeConfigRepo.findById(id);
    if (!existing) throw notFound("Fee rule");
    await assertRuleCanChange(existing.transactionType);
    const result = await PlatformFeeConfigRepo.softDelete(id);
    await recordChange(actor, "feeRule.deactivate", id, {
      previous: toApi(existing),
    });
    return result;
  }

  /** Who changed this rule, when, and from what to what — newest first. */
  static history(id: string) {
    return listAuditForTarget(id);
  }

  /**
   * What a new booking pays for this context, from the same resolver checkout
   * uses: the one service fee while it is in force, otherwise the fee rule.
   */
  static async preview(context: {
    transactionType: string;
    category?: string;
    subcategory?: string;
  }) {
    const policy = await loadFeePolicy();
    if (policy.mode === "legacy" || !isReplaced(context.transactionType)) {
      return this.ruleFor(context);
    }
    const scope = REPLACED_BY_SERVICE_FEE[context.transactionType];
    return {
      id: policy.id,
      name: scope ? SERVICE_FEE_NAME : `Inside the ${SERVICE_FEE_NAME}`,
      transactionType: context.transactionType,
      category: null,
      subcategory: null,
      percentage: scope ? serviceFeePercent(policy, scope) : 0,
      fixedAmount: null,
    };
  }

  /**
   * The separate-fee rule that wins for this context:
   * `resolveEventItemFeeRule` for Event lines (null means checkout would
   * refuse the line), `resolvePricingRule` otherwise.
   */
  private static async ruleFor(context: {
    transactionType: string;
    category?: string;
    subcategory?: string;
  }) {
    const rule =
      context.transactionType === EVENT_ITEM_TRANSACTION_TYPE
        ? await PricingSvc.resolveEventItemFeeRule({
            itemType: context.category,
            listingCategory: context.subcategory,
          })
        : context.transactionType === EVENT_PROCESSING_TRANSACTION_TYPE
          ? await PricingSvc.resolveProcessingFeeRule()
          : await PricingSvc.resolvePricingRule(context);
    return rule ? toApi(rule) : null;
  }

  /**
   * What each separate fee is right now, and the rule it comes from, if any.
   * `inForce` is false when the one service fee charges new bookings instead.
   */
  static async settings() {
    return Promise.all(FEE_SETTING_KEYS.map((key) => this.setting(key)));
  }

  private static async setting(key: FeeSettingKey) {
    const rule = await this.ruleFor({ transactionType: key });
    const { mode } = await loadFeePolicy();
    return {
      key,
      label: FEE_SETTINGS[key],
      percentage: rule?.percentage ?? defaultPercent(key),
      fixedAmount: rule?.fixedAmount ?? null,
      defaultPercentage: defaultPercent(key),
      rule: rule && { id: rule.id, name: rule.name },
      inForce: mode === "legacy" || !isReplaced(key),
    };
  }

  /**
   * Sets one fee's percentage: on its own general rule when it has one in
   * force, otherwise on a new rule. Rules for a category still win over it.
   * Only prices worked out from now on change; a booking keeps its own.
   */
  static async setSetting(
    key: FeeSettingKey,
    percentage: number,
    actor?: AuditActor,
  ) {
    const own = await PlatformFeeConfigRepo.findGeneral(key, new Date());
    if (own) await this.update(own.id, { percentage }, actor);
    else {
      await this.create(
        { name: FEE_SETTINGS[key], transactionType: key, percentage },
        actor,
      );
    }
    return this.setting(key);
  }
}
