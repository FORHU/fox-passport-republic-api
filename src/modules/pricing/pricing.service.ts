import { prisma, type AppTransactionClient } from "../../utils/prisma";
import {
  Prisma,
  type BillingRate,
  type PackageBilling,
  type PlatformFeeConfig,
} from "@prisma/client";
import { PLATFORM_FEE_PERCENT, PROCESSING_FEE_PERCENT } from "../../config";
import {
  buildEventBreakdown,
  percentOf,
  eventTemplateLines,
  type EventBreakdown,
  type EventBreakdownExclusions,
  type EventBreakdownInputLine,
  type EventTemplateForBreakdown,
} from "./event-breakdown";
import { AppError } from "../../utils/errors";
import PromotionRepo from "../promotion/promotion.repository";
import {
  loadFeePolicy,
  policyIdOf,
  SERVICE_FEE_NAME,
  serviceFeePercent,
  type FeePolicy,
} from "../fee-policy/fee-policy";
import { bookingDays } from "../../utils/booking-days";
import { calculateBillingPeriods } from "../../utils/pricing";
import { PACKAGE_REPRICE_REQUIRED, settlePackagePrice } from "./package-price";
import {
  EVENT_ITEM_TRANSACTION_TYPE,
  EVENT_PROCESSING_TRANSACTION_TYPE,
  type EventItemFeeInput,
  type EventItemFeeRate,
} from "./event-item-fee";
type Decimal = Prisma.Decimal;

export interface PricingContext {
  transactionType: string;
  category?: string;
  subcategory?: string;
  voucherCode?: string;
  userId?: string;
  // Which specific listing is being booked — only meaningful for
  // asset/service bookings. Checked against a provider-owned voucher's
  // Promotion.assetId/serviceId (see below): a Foxer's own code only works
  // on the listing it was scoped to, never any other listing of theirs or
  // anyone else's.
  assetId?: string;
  serviceId?: string;
  venueId?: string;
  hasLowerFees?: boolean;
  /** The policy of the Event being paid for (`Event.feePolicyId`). */
  feePolicyId?: string | null;
}

/**
 * How one price's fees are found, read once so every line of it is charged
 * under the same policy. `rules` are only there under the older fees.
 */
interface EventFees {
  policy: FeePolicy;
  rules: PlatformFeeConfig[];
}

export interface PricingBreakdown {
  subtotal: number;
  discount: {
    voucherId?: string;
    code?: string;
    type?: string;
    value?: number;
    amount: number;
  } | null;
  discountedSubtotal: number;
  platformFee: {
    ruleId?: string;
    name?: string;
    percentage?: number;
    fixedAmount?: number;
    amount: number;
  } | null;
  finalAmount: number;
}

/**
 * The most specific rule in `rules` for `context`, or null. A rule that names a
 * transaction type, category or subcategory only matches that value; among the
 * matches, subcategory outweighs category, which outweighs transaction type,
 * and `priority` breaks ties. Pure, so one fetched rule list can price many
 * lines (see `resolveEventItemFeeRates`).
 */
export function pickPricingRule<
  R extends Pick<
    PlatformFeeConfig,
    "transactionType" | "category" | "subcategory" | "priority"
  >,
>(
  rules: readonly R[],
  context: Pick<PricingContext, "transactionType" | "category" | "subcategory">,
): R | null {
  let bestMatch: R | null = null;
  let matchScore = -1;

  for (const rule of rules) {
    let score = 0;

    // Strict exclusions (if rule defines a context property, it must match)
    if (
      rule.transactionType &&
      rule.transactionType !== context.transactionType
    )
      continue;
    if (rule.category && rule.category !== context.category) continue;
    if (rule.subcategory && rule.subcategory !== context.subcategory) continue;

    // Scoring
    if (rule.transactionType === context.transactionType) score += 10;
    if (rule.category === context.category) score += 100;
    if (rule.subcategory === context.subcategory) score += 1000;

    score += rule.priority; // Allow manual override

    if (score > matchScore) {
      matchScore = score;
      bestMatch = rule;
    }
  }

  return bestMatch;
}

/** Rules in force right now: active, started, not yet ended. */
function activeRuleWhere(now: Date): Prisma.PlatformFeeConfigWhereInput {
  return {
    active: true,
    effectiveFrom: { lte: now },
    OR: [{ effectiveUntil: null }, { effectiveUntil: { gt: now } }],
  };
}

export default class PricingSvc {
  /**
   * Resolves the most specific pricing rule based on context.
   */
  static async resolvePricingRule(
    context: Pick<
      PricingContext,
      "transactionType" | "category" | "subcategory"
    >,
  ) {
    const rules = await prisma.platformFeeConfig.findMany({
      where: activeRuleWhere(new Date()),
      orderBy: {
        priority: "desc",
      },
    });

    return pickPricingRule(rules, context);
  }

  /**
   * FoxPassport's fee on a venue, gear or a service booked on its own. Every
   * such price comes through here: a new booking, its preview, and what a
   * change adds to a booking. Under the one service fee no rule is read, so
   * neither its percentage nor its fixed amount can be added on top.
   *
   * `bookedUnder` is an existing booking's `feePolicyId` (see `loadFeePolicy`);
   * leave it out for a new booking. `feePolicyId` in the answer is what the
   * booking stores.
   */
  static async directBookingFee(input: {
    scope: "venue" | "asset" | "service";
    category?: string;
    /** The Supplier's Passport perk: no fee. */
    hasLowerFees?: boolean;
    bookedUnder?: string | null;
  }): Promise<{ percent: number; fixed: number; feePolicyId: string | null }> {
    const policy = await loadFeePolicy(input.bookedUnder);
    const feePolicyId = policyIdOf(policy);
    if (input.hasLowerFees) return { percent: 0, fixed: 0, feePolicyId };
    if (policy.mode === "unified") {
      return {
        percent: serviceFeePercent(policy, input.scope),
        fixed: 0,
        feePolicyId,
      };
    }
    const rule = await this.resolvePricingRule({
      transactionType: input.scope,
      category: input.category,
    });
    return {
      percent: rule?.percentage
        ? rule.percentage.toNumber()
        : PLATFORM_FEE_PERCENT,
      fixed: rule?.fixedAmount?.toNumber() ?? 0,
      feePolicyId,
    };
  }

  /**
   * The fee on gear or a service added to a venue booked on its own (or to an
   * Event older than per-line prices). Such a booking has no commission and no
   * processing fee, so the item pays the fee it would pay booked alone.
   */
  static async itemOnDirectBooking(
    kind: "asset" | "service",
    category: string,
    price: Decimal,
    bookedUnder: string | null,
  ) {
    const { percent } = await this.directBookingFee({
      scope: kind,
      category,
      bookedUnder,
    });
    return {
      platformFeePct: percent,
      platformFeeAmount: percentOf(price, percent),
    };
  }

  /** The policy an Event is priced under, with its rules when it needs them. */
  private static async loadEventFees(
    bookedUnder: string | null | undefined,
    hasLines: boolean,
  ): Promise<EventFees> {
    const policy = await loadFeePolicy(bookedUnder);
    return {
      policy,
      rules:
        policy.mode === "legacy" && hasLines
          ? await this.fetchEventItemRules()
          : [],
    };
  }

  /**
   * The rules that can price an Event line: `event_item` rules in force that
   * have a percentage, and the `event_processing` ones for its processing fee
   * (`pickPricingRule` never mixes the two). Catch-all rules (no transaction type) are left out on
   * purpose: they were written for `event`/`sponsorship` pricing, and letting
   * their `priority` or `subcategory` compete would let them override the
   * `event_item` default, or block checkout with a fixed-amount-only rule.
   */
  private static fetchEventItemRules() {
    return prisma.platformFeeConfig.findMany({
      where: {
        AND: [
          activeRuleWhere(new Date()),
          {
            transactionType: {
              in: [
                EVENT_ITEM_TRANSACTION_TYPE,
                EVENT_PROCESSING_TRANSACTION_TYPE,
              ],
            },
            percentage: { not: null },
          },
        ],
      },
      orderBy: { priority: "desc" },
    });
  }

  private static pickEventItemRule(
    rules: PlatformFeeConfig[],
    item: { itemType?: string | null; listingCategory?: string | null },
  ) {
    return pickPricingRule(rules, {
      transactionType: EVENT_ITEM_TRANSACTION_TYPE,
      category: item.itemType ?? undefined,
      subcategory: item.listingCategory ?? undefined,
    });
  }

  private static pickProcessingRule(rules: PlatformFeeConfig[]) {
    return pickPricingRule(
      rules.filter(
        (r) => r.transactionType === EVENT_PROCESSING_TRANSACTION_TYPE,
      ),
      { transactionType: EVENT_PROCESSING_TRANSACTION_TYPE },
    );
  }

  /** The rule that sets the processing fee now, or null for the default. */
  static async resolveProcessingFeeRule() {
    return this.pickProcessingRule(await this.fetchEventItemRules());
  }

  /**
   * The rule that would price one Event line, or null when none would and
   * checkout would refuse it. The admin preview uses this, so it shows exactly
   * what `resolveEventItemFeeRates` charges.
   */
  static async resolveEventItemFeeRule(item: {
    itemType?: string | null;
    listingCategory?: string | null;
  }) {
    const rules = await this.fetchEventItemRules();
    return this.pickEventItemRule(rules, item);
  }

  /**
   * The FoxPassport fee rate for every Foxer line on an Event, from one query
   * (#264 T3.4). Only `event_item` rules with a percentage take part
   * (`fetchEventItemRules`); among them `category` = item type and
   * `subcategory` = the listing's category, so the admin's most specific rule
   * wins and the default rule (no category) covers the rest.
   *
   * The result is index-aligned with `items`. Percentages are in percent and
   * are never rescaled: a rule of 1 is 1%.
   *
   * Throws rather than pricing a line at 0% when no rule covers it. The
   * default rule from migration
   * `20261109130000_add_default_event_item_fee_rule` prevents that unless an
   * admin deactivates or ends it.
   */
  static async resolveEventItemFeeRates(
    items: readonly EventItemFeeInput[],
  ): Promise<EventItemFeeRate[]> {
    if (items.length === 0) return [];
    return this.feeRatesFromRules(await this.fetchEventItemRules(), items);
  }

  /** `resolveEventItemFeeRates` against rules already fetched. */
  private static feeRatesFromRules(
    rules: PlatformFeeConfig[],
    items: readonly EventItemFeeInput[],
  ): EventItemFeeRate[] {
    return items.map((item) => {
      const rule = this.pickEventItemRule(rules, item);
      if (!rule || rule.percentage == null) {
        const what = item.listingCategory
          ? `${item.itemType} (${item.listingCategory})`
          : item.itemType;
        throw new AppError(
          `No FoxPassport fee rule covers ${what} on an Event. ` +
            `Add, reactivate or extend an "${EVENT_ITEM_TRANSACTION_TYPE}" fee rule with a percentage and no category.`,
          500,
          "EVENT_ITEM_FEE_RULE_MISSING",
        );
      }
      return {
        percentage: rule.percentage.toNumber(),
        ruleId: rule.id,
        ruleName: rule.name,
      };
    });
  }

  /**
   * The full price breakdown for an Event built from `template` (#264 T4):
   * every Foxer line with its commission, FoxPassport fee and processing fee,
   * plus the totals. See `event-breakdown.ts` for the formula and rounding.
   *
   * - `commissionPct` is the EventFoxer's rate: the Event's snapshot once it
   *   has a booking, otherwise the EventFoxer's current rate. The caller picks.
   * - The FoxPassport fee per line comes only from `event_item` fee rules
   *   (`resolveEventItemFeeRates`), never from `PLATFORM_FEE_PERCENT` or the
   *   template's `platformFeePct`.
   * - The processing fee is the `event_processing` rule's, or
   *   `PROCESSING_FEE_PERCENT` without one, unless `processingFeePct` is given.
   * - `days` (default 1) prices an event booked over several days: every
   *   Foxer's price is per day, and the fees follow from it.
   */
  static async calculateEventBreakdown(
    template: EventTemplateForBreakdown,
    commissionPct: number,
    exclusions?: EventBreakdownExclusions,
    options?: {
      processingFeePct?: number;
      eventFoxerId?: string;
      days?: number;
      bookedUnder?: string | null;
    },
  ): Promise<EventBreakdown> {
    const [breakdown] = await this.calculateEventBreakdowns(
      [
        {
          template,
          commissionPct,
          exclusions,
          eventFoxerId: options?.eventFoxerId,
          days: options?.days,
        },
      ],
      options,
    );
    return breakdown;
  }

  /**
   * `calculateEventBreakdown` for many templates with one fee-rule query, for
   * the browse lists (#264 T6). Index-aligned with `entries`.
   */
  static async calculateEventBreakdowns(
    entries: readonly {
      template: EventTemplateForBreakdown;
      commissionPct: number;
      exclusions?: EventBreakdownExclusions;
      /** The EventFoxer; their approved venue affiliations set those venues' prices. */
      eventFoxerId?: string;
      /** How many days the event runs; each line's price is per day. */
      days?: number;
    }[],
    options?: { processingFeePct?: number; bookedUnder?: string | null },
  ): Promise<EventBreakdown[]> {
    const affiliationPrices = await this.fetchAffiliationVenuePrices(entries);
    const linesPerEntry = entries.map((e) => {
      const lines = eventTemplateLines(
        e.template,
        e.exclusions,
        e.eventFoxerId ? affiliationPrices.get(e.eventFoxerId) : undefined,
      );
      const days = e.days ?? 1;
      if (!Number.isInteger(days) || days < 1) {
        throw new AppError("days must be a whole number of 1 or more", 400);
      }
      return days === 1
        ? lines
        : lines.map((line) => ({
            ...line,
            unitPrice: new Prisma.Decimal(line.unitPrice?.toString() ?? 0).mul(
              days,
            ),
          }));
    });
    const fees = await this.loadEventFees(
      options?.bookedUnder,
      linesPerEntry.some((lines) => lines.length > 0),
    );
    return entries.map((entry, i) =>
      this.breakdownFromFees(
        fees,
        linesPerEntry[i],
        entry.commissionPct,
        options,
      ),
    );
  }

  /**
   * What booking a package for these dates costs and pays (api#858). The
   * customer's price is the package's: per day for each day booked, or
   * `eventPrice` once. Each Supplier's price is their own rate over the time
   * they are reserved, and the Event Foxer keeps the rest. Throws
   * `PackagePriceTooLowError` when the price doesn't cover the Suppliers and
   * fees. Every booking of a package is priced here.
   */
  static async calculatePackageBreakdown(input: {
    template: EventTemplateForBreakdown;
    commissionPct: number;
    exclusions?: EventBreakdownExclusions;
    eventFoxerId?: string;
    startAt: Date;
    endAt: Date;
    billing?: PackageBilling | null;
    eventPrice?: Prisma.Decimal.Value | null;
    /** An existing Event's `feePolicyId`; leave out for a new booking. */
    bookedUnder?: string | null;
  }): Promise<EventBreakdown> {
    const { template, exclusions, eventFoxerId, startAt, endAt } = input;
    // Also refuses dates the wrong way round and stays over the maximum.
    const days = bookingDays(startAt, endAt);
    const perEvent = input.billing === "per_event";
    if (perEvent && input.eventPrice == null) {
      throw new AppError(
        "This package has no event price yet, so it can't be booked.",
        409,
        PACKAGE_REPRICE_REQUIRED,
      );
    }
    const agreed = await this.fetchAffiliationVenuePrices([
      { template, eventFoxerId },
    ]);
    const lines = eventTemplateLines(
      template,
      exclusions,
      eventFoxerId ? agreed.get(eventFoxerId) : undefined,
    );
    const fees = await this.loadEventFees(input.bookedUnder, lines.length > 0);
    const times = (line: EventBreakdownInputLine, n: number) => ({
      ...line,
      unitPrice: new Prisma.Decimal(line.unitPrice?.toString() ?? 0).mul(n),
    });
    const periods = lines.map((line) => {
      if (!line.billingRate) {
        throw new AppError(
          `The ${line.kind} was loaded without its billing rate, so it can't be priced.`,
          500,
        );
      }
      return calculateBillingPeriods(
        startAt,
        endAt,
        line.billingRate as BillingRate,
      );
    });

    const selling = perEvent
      ? null
      : this.breakdownFromFees(
          fees,
          lines.map((line) => times(line, days)),
          input.commissionPct,
        );
    // Every Supplier is paid by the day: the price is made of what they earn.
    if (selling && periods.every((n) => n === days)) return selling;

    const costs = this.breakdownFromFees(
      fees,
      lines.map((line, i) => times(line, periods[i])),
      0,
    );
    return settlePackagePrice(
      selling?.total ?? input.eventPrice!,
      costs,
      perEvent
        ? "Raise its price"
        : // A per-day price is the listings' own: there is none to raise.
          "Sell it per event at a price that covers them, or change its items",
    );
  }

  /**
   * The price a venue's Mayor agreed with an EventFoxer, for every approved
   * affiliation that lets them attach it (`template:attach`), by EventFoxer
   * then venue id. That price is the Mayor's own price for this EventFoxer,
   * so it replaces the listing price (#264, owner decision 2026-11-09). One
   * query for every template in `entries`.
   */
  private static async fetchAffiliationVenuePrices(
    entries: readonly {
      template: EventTemplateForBreakdown;
      eventFoxerId?: string;
    }[],
  ): Promise<Map<string, Map<string, Prisma.Decimal>>> {
    const pairs = entries.flatMap((e) =>
      e.eventFoxerId
        ? (e.template.templateVenues ?? []).flatMap((tv) =>
            tv.venue?.id
              ? [{ venueId: tv.venue.id, eventFoxerId: e.eventFoxerId! }]
              : [],
          )
        : [],
    );
    const byFoxer = new Map<string, Map<string, Prisma.Decimal>>();
    if (pairs.length === 0) return byFoxer;

    const affiliations = await prisma.venueEventFoxerAffiliation.findMany({
      where: {
        OR: pairs,
        status: "approved",
        permissions: { has: "template:attach" },
        agreedPrice: { not: null },
      },
      select: { venueId: true, eventFoxerId: true, agreedPrice: true },
    });
    for (const a of affiliations) {
      if (!a.agreedPrice) continue;
      const venues = byFoxer.get(a.eventFoxerId) ?? new Map();
      venues.set(a.venueId, a.agreedPrice);
      byFoxer.set(a.eventFoxerId, venues);
    }
    return byFoxer;
  }

  /**
   * The breakdown for lines that don't come from a template: a booked Event's
   * transactions, priced at checkout when they have no stored snapshot (an
   * item added to the booking afterwards, #264 T12.1). `bookedUnder` is that
   * Event's `feePolicyId`, so what is added to it pays the fees it was booked
   * with; leave it out only for something new.
   */
  static async calculateEventBreakdownForLines(
    lines: readonly EventBreakdownInputLine[],
    commissionPct: number,
    options?: { processingFeePct?: number; bookedUnder?: string | null },
  ): Promise<EventBreakdown> {
    const fees = await this.loadEventFees(
      options?.bookedUnder,
      lines.length > 0,
    );
    return this.breakdownFromFees(fees, lines, commissionPct, options);
  }

  private static breakdownFromFees(
    { policy, rules }: EventFees,
    lines: readonly EventBreakdownInputLine[],
    commissionPct: number,
    options?: { processingFeePct?: number },
  ): EventBreakdown {
    if (policy.mode === "unified") {
      // The one service fee: no rule and no processing fee, whatever is set.
      const fee = {
        percentage: serviceFeePercent(policy, "event"),
        ruleName: SERVICE_FEE_NAME,
      };
      return {
        ...buildEventBreakdown(lines, {
          commissionPct,
          platformFees: lines.map(() => fee),
          processingFeePct: 0,
        }),
        feePolicyId: policy.id,
      };
    }
    const platformFees = this.feeRatesFromRules(
      rules,
      lines.map((line) => ({
        itemType: line.kind,
        listingCategory: line.category,
      })),
    );
    return buildEventBreakdown(lines, {
      commissionPct,
      platformFees,
      processingFeePct:
        options?.processingFeePct ??
        this.pickProcessingRule(rules)?.percentage?.toNumber() ??
        PROCESSING_FEE_PERCENT,
    });
  }

  /**
   * The eligibility rules shared by an explicitly-typed code
   * (`validateAndCalculateVoucher`, throws with a specific reason) and
   * auto-apply matching (`findAutoApplyDiscount`, silently skips whatever
   * doesn't qualify) — one place these checks live, so the two paths can
   * never drift apart on what counts as "valid right now."
   */
  private static evaluateVoucherEligibility(
    voucher: { active: boolean },
    promo: {
      active: boolean;
      startDate: Date | null;
      endDate: Date | null;
      minSubtotal: Decimal | null;
      transactionType: string | null;
      category: string | null;
      assetId: string | null;
      serviceId: string | null;
      venueId: string | null;
    },
    subtotal: number,
    context: PricingContext,
  ): { ok: true } | { ok: false; reason: string } {
    if (!voucher.active || !promo.active) {
      return { ok: false, reason: "Invalid or inactive voucher code." };
    }

    if (
      "ownerUserId" in voucher &&
      voucher.ownerUserId &&
      voucher.ownerUserId !== context.userId
    ) {
      return { ok: false, reason: "Voucher belongs to another user." };
    }

    const now = new Date();
    if (promo.startDate && promo.startDate > now) {
      return { ok: false, reason: "Voucher is not yet active." };
    }
    if (promo.endDate && promo.endDate < now) {
      return { ok: false, reason: "Voucher has expired." };
    }
    if (promo.minSubtotal && subtotal < promo.minSubtotal.toNumber()) {
      return {
        ok: false,
        reason: `Minimum subtotal of ${promo.minSubtotal.toNumber()} required for this voucher.`,
      };
    }
    if (
      promo.transactionType &&
      promo.transactionType !== context.transactionType
    ) {
      return {
        ok: false,
        reason: "Voucher not valid for this transaction type.",
      };
    }
    if (promo.category && promo.category !== context.category) {
      return { ok: false, reason: "Voucher not valid for this category." };
    }
    // A Foxer-owned voucher only works on the exact listing it was scoped
    // to — an admin/platform-wide voucher (assetId/serviceId/venueId all
    // null) skips this check entirely.
    if (promo.assetId && promo.assetId !== context.assetId) {
      return { ok: false, reason: "Voucher not valid for this listing." };
    }
    if (promo.serviceId && promo.serviceId !== context.serviceId) {
      return { ok: false, reason: "Voucher not valid for this listing." };
    }
    if (promo.venueId && promo.venueId !== context.venueId) {
      return { ok: false, reason: "Voucher not valid for this listing." };
    }
    return { ok: true };
  }

  private static async checkVoucherLimits(
    promotionId: string,
    usageLimit: number | null,
    perUserLimit: number | null,
    userId: string | undefined,
    db: AppTransactionClient = prisma,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    if (usageLimit === null && perUserLimit === null) return { ok: true };
    const held = await PromotionRepo.unpaidHolds(
      promotionId,
      userId ?? null,
      db,
    );
    if (perUserLimit !== null && userId) {
      const userUsage = await db.voucherRedemption.count({
        where: { voucher: { promotionId }, userId },
      });
      if (userUsage >= perUserLimit) {
        return {
          ok: false,
          reason: "You have reached the usage limit for this voucher.",
        };
      }
      if (userUsage + held.mine >= perUserLimit) {
        return {
          ok: false,
          reason:
            "This voucher is on a booking you haven't paid for yet. Pay for that booking, or cancel it to use the voucher here.",
        };
      }
    }
    if (usageLimit !== null) {
      const globalUsage = await db.voucherRedemption.count({
        where: { voucher: { promotionId } },
      });
      if (globalUsage + held.all >= usageLimit) {
        return { ok: false, reason: "Voucher usage limit reached." };
      }
    }
    return { ok: true };
  }

  /**
   * Checks a voucher's limits again as its booking is made, one booking at a
   * time per promotion: two made at the same moment can't both take the last
   * use. Call it first in the transaction that creates the booking.
   */
  static async holdVoucher(
    tx: AppTransactionClient,
    voucherId: string | null,
    userId: string,
  ): Promise<void> {
    if (!voucherId) return;
    const voucher = await tx.voucher.findUnique({
      where: { id: voucherId },
      include: { promotion: true },
    });
    const promo = voucher?.promotion;
    if (!promo || (promo.usageLimit === null && promo.perUserLimit === null))
      return;
    await tx.$executeRaw`SELECT id FROM promotions WHERE id = ${promo.id} FOR UPDATE`;
    const limits = await this.checkVoucherLimits(
      promo.id,
      promo.usageLimit,
      promo.perUserLimit,
      userId,
      tx,
    );
    if (!limits.ok) throw new Error(limits.reason);
  }

  private static calculateDiscountAmount(
    promo: {
      discountType: string;
      discountValue: Decimal;
      maxDiscount: Decimal | null;
    },
    subtotal: number,
  ): number {
    const discountValueNum = promo.discountValue.toNumber();
    let discountAmount =
      promo.discountType === "percentage"
        ? (subtotal * discountValueNum) / 100
        : discountValueNum;

    if (promo.maxDiscount && discountAmount > promo.maxDiscount.toNumber()) {
      discountAmount = promo.maxDiscount.toNumber();
    }
    if (discountAmount > subtotal) {
      discountAmount = subtotal;
    }
    return discountAmount;
  }

  /**
   * Validates a voucher code against the context and calculates the discount amount.
   */
  static async validateAndCalculateVoucher(
    code: string,
    subtotal: number,
    context: PricingContext,
  ) {
    const voucher = await prisma.voucher.findUnique({
      where: { code },
      include: { promotion: true },
    });
    if (!voucher) throw new Error("Invalid or inactive voucher code.");

    const promo = voucher.promotion;
    const eligibility = this.evaluateVoucherEligibility(
      voucher,
      promo,
      subtotal,
      context,
    );
    if (!eligibility.ok) throw new Error(eligibility.reason);

    const limits = await this.checkVoucherLimits(
      promo.id,
      promo.usageLimit,
      promo.perUserLimit,
      context.userId,
    );
    if (!limits.ok) throw new Error(limits.reason);

    return {
      voucher,
      promotion: promo,
      discountAmount: this.calculateDiscountAmount(promo, subtotal),
    };
  }

  /**
   * Finds the best-for-the-citizen auto-apply promotion for this context, if
   * any — no code involved. "Best" = largest resulting discount among every
   * eligible `autoApply` promotion currently in scope; ties are broken by
   * whichever `Promotion` was created most recently. Returns null rather
   * than throwing when nothing qualifies, since silence is the correct UX
   * for a promotion nobody typed a code for.
   */
  static async findAutoApplyDiscount(
    subtotal: number,
    context: PricingContext,
    // Restricts candidates to Foxer-owned (assetId/serviceId/venueId set)
    // promotions — used by `resolveEventLineItemDiscounts` when scanning a
    // single Event line item, so a platform-wide auto-apply promo isn't
    // matched (and discounted) once per item; it's handled once against the
    // blended total by the ordinary unscoped call to this same method.
    options: { scopedOnly?: boolean } = {},
  ) {
    const candidates = await prisma.voucher.findMany({
      where: {
        active: true,
        promotion: {
          active: true,
          autoApply: true,
          ...(options.scopedOnly
            ? {
                OR: [
                  { assetId: { not: null } },
                  { serviceId: { not: null } },
                  { venueId: { not: null } },
                ],
              }
            : {}),
        },
      },
      include: { promotion: true },
      orderBy: { promotion: { createdAt: "desc" } },
    });

    let best: {
      voucher: (typeof candidates)[number];
      discountAmount: number;
    } | null = null;

    for (const voucher of candidates) {
      const promo = voucher.promotion;
      const eligibility = this.evaluateVoucherEligibility(
        voucher,
        promo,
        subtotal,
        context,
      );
      if (!eligibility.ok) continue;

      const limits = await this.checkVoucherLimits(
        promo.id,
        promo.usageLimit,
        promo.perUserLimit,
        context.userId,
      );
      if (!limits.ok) continue;

      const discountAmount = this.calculateDiscountAmount(promo, subtotal);
      if (!best || discountAmount > best.discountAmount) {
        best = { voucher, discountAmount };
      }
    }

    if (!best) return null;
    return {
      voucher: best.voucher,
      promotion: best.voucher.promotion,
      discountAmount: best.discountAmount,
    };
  }

  /**
   * Per-line-item discount resolution for a multi-provider Event checkout —
   * unlike `calculatePrice`, which treats the whole cart as one blended
   * subtotal, this lets each provider's own line item (venue/gear/talent)
   * carry its own Foxer-owned voucher, so that Foxer's own payout — not the
   * platform's — funds their own discount (see `PaymentPayoutSvc.
   * allocatePayouts`'s per-item discount handling).
   *
   * `explicitCodes` may contain any mix of scoped (Foxer-owned) and at most
   * one unscoped (platform-wide) code — unscoped codes aren't resolved here;
   * the caller runs its usual `calculatePrice` pass against the
   * item-discounted remainder for that (see `EventCheckoutSvc`). Throws on
   * anything a citizen actually typed and got wrong (invalid code, code
   * that matches nothing in this cart, two codes aimed at the same item,
   * more than one unscoped code) — silent skip is only correct for
   * auto-apply, which nobody explicitly asked for.
   */
  static async resolveEventLineItemDiscounts(
    items: {
      sourceId: string;
      amount: number;
      transactionType: string;
      category?: string;
      assetId?: string;
      serviceId?: string;
      venueId?: string;
    }[],
    explicitCodes: string[],
    userId: string,
  ): Promise<{
    itemDiscounts: Map<
      string,
      { voucherId: string; promotionId: string; discountAmount: number }
    >;
    blanketCode?: string;
  }> {
    const itemDiscounts = new Map<
      string,
      { voucherId: string; promotionId: string; discountAmount: number }
    >();
    const claimedItemIds = new Set<string>();
    let blanketCode: string | undefined;

    for (const raw of explicitCodes) {
      const code = raw.trim();
      if (!code) continue;

      const voucher = await prisma.voucher.findUnique({
        where: { code },
        include: { promotion: true },
      });
      if (!voucher)
        throw new Error(`Invalid or inactive voucher code: ${code}`);
      const promo = voucher.promotion;
      const isScoped = !!(promo.assetId || promo.serviceId || promo.venueId);

      if (!isScoped) {
        if (blanketCode) {
          throw new Error(
            "Only one platform-wide voucher may be used per checkout.",
          );
        }
        blanketCode = code;
        continue;
      }

      const item = items.find(
        (it) =>
          (promo.assetId && promo.assetId === it.assetId) ||
          (promo.serviceId && promo.serviceId === it.serviceId) ||
          (promo.venueId && promo.venueId === it.venueId),
      );
      if (!item) {
        throw new Error(
          `Voucher ${code} does not apply to anything in this event.`,
        );
      }
      if (claimedItemIds.has(item.sourceId)) {
        throw new Error(
          `More than one voucher was entered for the same item (${code}).`,
        );
      }

      const eligibility = this.evaluateVoucherEligibility(
        voucher,
        promo,
        item.amount,
        {
          transactionType: item.transactionType,
          category: item.category,
          assetId: item.assetId,
          serviceId: item.serviceId,
          venueId: item.venueId,
        },
      );
      if (!eligibility.ok) throw new Error(`${code}: ${eligibility.reason}`);

      const limits = await this.checkVoucherLimits(
        promo.id,
        promo.usageLimit,
        promo.perUserLimit,
        userId,
      );
      if (!limits.ok) throw new Error(`${code}: ${limits.reason}`);

      itemDiscounts.set(item.sourceId, {
        voucherId: voucher.id,
        promotionId: promo.id,
        discountAmount: this.calculateDiscountAmount(promo, item.amount),
      });
      claimedItemIds.add(item.sourceId);
    }

    // Auto-apply, scoped-only — only for items nobody typed a code for.
    for (const item of items) {
      if (claimedItemIds.has(item.sourceId)) continue;

      const auto = await this.findAutoApplyDiscount(
        item.amount,
        {
          transactionType: item.transactionType,
          category: item.category,
          assetId: item.assetId,
          serviceId: item.serviceId,
          venueId: item.venueId,
          userId,
        },
        { scopedOnly: true },
      );
      if (!auto) continue;

      itemDiscounts.set(item.sourceId, {
        voucherId: auto.voucher.id,
        promotionId: auto.promotion.id,
        discountAmount: auto.discountAmount,
      });
      claimedItemIds.add(item.sourceId);
    }

    return { itemDiscounts, blanketCode };
  }

  /**
   * Calculates the full pricing breakdown sequentially:
   * Base Subtotal -> Discount -> Discounted Subtotal -> Platform Fee -> Final Amount
   */
  static async calculatePrice(
    subtotal: Decimal | number,
    context: PricingContext,
  ): Promise<PricingBreakdown> {
    const subtotalNum =
      subtotal instanceof Prisma.Decimal ? subtotal.toNumber() : subtotal;
    let discountAmount = 0;
    let appliedVoucher = null;

    // 1. Discount/Voucher — an explicitly-typed code always wins; otherwise
    // fall back to whatever auto-apply promotion best matches, if any.
    if (context.voucherCode && context.userId) {
      const validated = await this.validateAndCalculateVoucher(
        context.voucherCode,
        subtotalNum,
        context,
      );
      discountAmount = validated.discountAmount;
      appliedVoucher = {
        voucherId: validated.voucher.id,
        code: validated.voucher.code,
        type: validated.promotion.discountType,
        value: validated.promotion.discountValue.toNumber(),
        amount: discountAmount,
      };
    } else if (context.userId) {
      const auto = await this.findAutoApplyDiscount(subtotalNum, context);
      if (auto) {
        discountAmount = auto.discountAmount;
        appliedVoucher = {
          voucherId: auto.voucher.id,
          code: auto.voucher.code,
          type: auto.promotion.discountType,
          value: auto.promotion.discountValue.toNumber(),
          amount: discountAmount,
        };
      }
    }

    // 2. Discounted Subtotal
    const discountedSubtotal = subtotalNum - discountAmount;

    // 3. Platform Fee
    let platformFeeAmount = 0;
    let appliedRule = null;

    if (context.hasLowerFees) {
      appliedRule = {
        name: "Passport Level 3 Perk (0% Platform Fee)",
        percentage: 0,
        fixedAmount: 0,
        amount: 0,
      };
    } else {
      // Sponsorships, and Events with no per-line prices. Only such an Event
      // booked under the one service fee has a policy; the rest keep the rules.
      const policy = await loadFeePolicy(context.feePolicyId ?? null);
      const resolvedRule =
        policy.mode === "legacy"
          ? await this.resolvePricingRule(context)
          : null;
      if (policy.mode === "unified") {
        const percentageNum = serviceFeePercent(policy, "event");
        platformFeeAmount = (discountedSubtotal * percentageNum) / 100;
        appliedRule = {
          name: SERVICE_FEE_NAME,
          percentage: percentageNum,
          fixedAmount: 0,
          amount: platformFeeAmount,
        };
      } else if (resolvedRule) {
        const percentageNum = resolvedRule.percentage
          ? resolvedRule.percentage.toNumber()
          : 0;
        const fixedAmountNum = resolvedRule.fixedAmount
          ? resolvedRule.fixedAmount.toNumber()
          : 0;

        platformFeeAmount =
          (discountedSubtotal * percentageNum) / 100 + fixedAmountNum;

        appliedRule = {
          ruleId: resolvedRule.id,
          name: resolvedRule.name,
          percentage: percentageNum,
          fixedAmount: fixedAmountNum,
          amount: platformFeeAmount,
        };
      } else {
        const percentageNum = PLATFORM_FEE_PERCENT;
        platformFeeAmount = (discountedSubtotal * percentageNum) / 100;
        appliedRule = {
          name: "Standard Platform Fee",
          percentage: percentageNum,
          fixedAmount: 0,
          amount: platformFeeAmount,
        };
      }
    }

    // 4. Final Amount
    const finalAmount = discountedSubtotal + platformFeeAmount;

    return {
      subtotal: subtotalNum,
      discount: appliedVoucher,
      discountedSubtotal,
      platformFee: appliedRule,
      finalAmount,
    };
  }
}
