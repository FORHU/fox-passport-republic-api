import { RoleType } from "@prisma/client";
import type { Clause } from "./agreement.content";
import type { TermDefinition } from "./agreement.terms";
import { EVENT_FOXER_DRAFT } from "./event-foxer.draft";

interface Draft {
  title: string;
  clauses: Clause[];
  termsDefinition: TermDefinition[];
}

/**
 * Starting texts for the other Foxers' agreements (api#944).
 *
 * DRAFT - not legal advice, needs review by a Philippine lawyer.
 *
 * As with the Event Foxer's: a visible [TO BE DECIDED: ...] where nobody has
 * decided, never a guess. Clauses that say the same for everyone come from the
 * Event Foxer's, so they can't drift apart.
 */
const MARK = "(DRAFT - not legal advice, needs review by a Philippine lawyer)";

/** An Event Foxer clause, for someone with another role. */
function shared(key: string, roleName: string): Clause {
  const clause = EVENT_FOXER_DRAFT.clauses.find((c) => c.key === key)!;
  return {
    ...clause,
    body: clause.body
      .replace(/the Event Foxer/g, `the ${roleName}`)
      .replace(/your Event Foxer role/g, `your ${roleName} role`),
  };
}

const term = (key: string) =>
  EVENT_FOXER_DRAFT.termsDefinition.find((t) => t.key === key)!;

const VENUE = "Venue Foxer";
const VENUE_FOXER_DRAFT: Draft = {
  title: `Venue Foxer Agreement ${MARK}`,
  clauses: [
    shared("parties", VENUE),
    {
      key: "roles_and_responsibilities",
      heading: "Roles and responsibilities",
      body: `You offer your venue on FoxPassport: you describe it truthfully, keep its price, capacity, photos and calendar up to date, answer requests, and give the customer the venue as booked. You decide which Event Foxers may host at your venue, and whether an event there may be public.

FoxPassport runs the platform: it shows your venue, takes payment from customers, pays out what is owed and helps when something goes wrong.

[TO BE DECIDED: proof that you own the venue or may rent it out, and who is responsible for permits, fire safety, insurance and taxes]`,
    },
    {
      key: "venue_condition_and_rules",
      heading: "The venue and its house rules",
      body: `The venue must be safe, clean and as described when the booking starts. Your house rules must be shown on FoxPassport before a customer books; rules added later don't apply to that booking.

[TO BE DECIDED: how damage is proven and paid for, whether a security deposit is allowed, and who is liable for injuries]`,
    },
    shared("platform_exclusivity", VENUE),
    {
      key: "platform_commission",
      heading: "What FoxPassport earns",
      body: `FoxPassport earns a commission on bookings of your venue. Your rate is "Platform commission" in the commercial terms.

[TO BE DECIDED: the standard percentage, the amount it is worked out on, and how it relates to the platform fee and the processing fee customers already pay]`,
    },
    {
      key: "revenue_sharing",
      heading: "Sharing revenue with investors",
      body: `If you accept an investor for your venue, their share is a percentage of the venue's eligible net revenue: the eligible revenue, less refunds. It is taken from your part, not added to what the customer pays.

Example, without fees and taxes: 100,000 of revenue less a 20,000 refund is 80,000. An investor with a 20% share receives 16,000 and you 64,000.

[TO BE DECIDED: which amounts count as eligible revenue, and how fees and taxes are taken off]`,
    },
    {
      key: "refund_liability",
      heading: "Who bears a refund",
      body: `A refund of your venue lowers what you are paid for it. If you share revenue with an investor, each of you bears it in proportion to your share. A refund of something else in the same event doesn't lower your payout.

Refunds are made through FoxPassport only.

[TO BE DECIDED: how an amount already paid out is recovered, and any cap on liability]`,
    },
    {
      key: "cancellation",
      heading: "Cancellation",
      body: `If a customer cancels, the cancellation policy of your venue shown when they booked decides what they get back.

If you can't provide the venue any more, you must say so through FoxPassport as early as you can.

[TO BE DECIDED: what the customer receives when the Venue Foxer cancels, the notice period, and any charge to the Venue Foxer]`,
    },
    shared("payout_settlement", VENUE),
    shared("dispute_resolution", VENUE),
    shared("fraud_and_violations", VENUE),
    shared("termination", VENUE),
    shared("amendments", VENUE),
  ],
  termsDefinition: EVENT_FOXER_DRAFT.termsDefinition,
};

const PROVIDER = "Provider Foxer";
const PROVIDER_FOXER_DRAFT: Draft = {
  title: `Provider Foxer Agreement ${MARK}`,
  clauses: [
    shared("parties", PROVIDER),
    {
      key: "roles_and_responsibilities",
      heading: "Roles and responsibilities",
      body: `You offer gear, services or both on FoxPassport: you describe them truthfully, keep prices and availability up to date, answer requests in time, and deliver what was booked, when and where it was booked.

FoxPassport runs the platform: it shows your listings, takes payment from customers, pays out what is owed and helps when something goes wrong.

[TO BE DECIDED: whether the Provider Foxer is an independent contractor, and who is responsible for permits, licenses, insurance and taxes]`,
    },
    {
      key: "delivery_and_quality",
      heading: "Gear and services",
      body: `Gear must work, be safe and match its listing. Services must be done by you or people you are responsible for.

[TO BE DECIDED: how lost or damaged gear is proven and paid for, late returns, and who pays for delivery and setup]`,
    },
    shared("platform_exclusivity", PROVIDER),
    {
      key: "platform_commission",
      heading: "What FoxPassport earns",
      body: `FoxPassport earns a commission on bookings of your gear and services. Your rate is "Platform commission" in the commercial terms.

[TO BE DECIDED: the standard percentage, the amount it is worked out on, and how it relates to the platform fee and the processing fee customers already pay]`,
    },
    {
      key: "supplier_compensation",
      heading: "Your pay in event packages",
      body: `When you are part of an event package, you are paid by your own billing rate for the time that is actually reserved. The package owner pays for this. Your pay is not lowered to fit the package's selling price.

A price you agreed with the package owner through FoxPassport applies to that booking.`,
    },
    {
      key: "refund_liability",
      heading: "Who bears a refund",
      body: `A refund of your gear or service lowers what you are paid for it. A refund of something else in the same event doesn't lower your payout.

Refunds are made through FoxPassport only.

[TO BE DECIDED: how an amount already paid out is recovered, and any cap on liability]`,
    },
    {
      key: "cancellation",
      heading: "Cancellation and withdrawing",
      body: `If a customer cancels, the cancellation policy shown when they booked decides what they get back.

If you can't deliver, you must withdraw through FoxPassport as early as you can, so a replacement can be found. You are not paid for what you didn't deliver.

[TO BE DECIDED: the notice period for withdrawing, any charge to the Provider Foxer, and what happens after repeated withdrawals]`,
    },
    shared("payout_settlement", PROVIDER),
    shared("dispute_resolution", PROVIDER),
    shared("fraud_and_violations", PROVIDER),
    shared("termination", PROVIDER),
    shared("amendments", PROVIDER),
  ],
  termsDefinition: EVENT_FOXER_DRAFT.termsDefinition,
};

const INVESTOR = "Investor";
const INVESTOR_DRAFT: Draft = {
  title: `Investor Agreement ${MARK}`,
  clauses: [
    shared("parties", INVESTOR),
    {
      key: "roles_and_responsibilities",
      heading: "Roles and responsibilities",
      body: `You support venues or events on FoxPassport in return for a share of their revenue. The venue or event owner runs it and makes the decisions about it.

FoxPassport runs the platform: it records what you and the owner agree, works out your share and pays it out. FoxPassport is not a party to the investment itself.

[TO BE DECIDED: whether this may be offered under Philippine securities law and needs registration with the SEC, who may invest, and what has to be disclosed to them]`,
    },
    {
      key: "investment_risk",
      heading: "No promised return",
      body: `Your share depends on real bookings. A return is not promised, and you may receive less than you put in, or nothing.

[TO BE DECIDED: whether and when what you put in can be returned, and what happens if the venue closes or the event is cancelled]`,
    },
    {
      key: "revenue_sharing",
      heading: "Your revenue share",
      body: `The share for each investment is the percentage that you and the owner accepted on FoxPassport. It is worked out on the eligible net revenue: the eligible revenue, less refunds.

Example, without fees and taxes: 100,000 of revenue less a 20,000 refund is 80,000. With a 20% share you receive 16,000 and the owner 64,000.

If a share is ended, it still counts for bookings paid before its end date, and not for later ones.

[TO BE DECIDED: which amounts count as eligible revenue, how fees and taxes are taken off, and the notice for ending a share]`,
    },
    {
      key: "refund_liability",
      heading: "Refunds",
      body: `A refund lowers the eligible net revenue, so you and the owner each bear it in proportion to your share. If your share was already paid, the part that belongs to the refund is taken back. The same refund is never taken off twice.

[TO BE DECIDED: how it is recovered when you have no later payout to take it from, and any cap on liability]`,
    },
    {
      key: "platform_exclusivity",
      heading: "Agreements and payments stay on FoxPassport",
      body: `An investment that starts on FoxPassport, and every payment of its revenue share, must go through FoxPassport.

[TO BE DECIDED: how the money you invest is paid to the owner, how long this rule applies, and what happens if it is broken]`,
    },
    shared("payout_settlement", INVESTOR),
    shared("dispute_resolution", INVESTOR),
    shared("fraud_and_violations", INVESTOR),
    {
      key: "termination",
      heading: "Ending this agreement",
      body: `Either side may end this agreement by giving notice. The length is "Notice to end the agreement" in the commercial terms.

Shares from bookings already paid, refunds and other amounts still owed are settled after the agreement ends.

[TO BE DECIDED: the standard notice period, when it can end at once, and what happens to investments that are still running]`,
    },
    shared("amendments", INVESTOR),
  ],
  termsDefinition: [
    "payoutDays",
    "terminationNoticeDays",
    "specialConditions",
  ].map(term),
};

/** The standard text an admin starts a role's template from. */
export const STANDARD_DRAFTS: Partial<Record<RoleType, Draft>> = {
  [RoleType.eventFoxer]: EVENT_FOXER_DRAFT,
  [RoleType.venueFoxer]: VENUE_FOXER_DRAFT,
  [RoleType.providerFoxer]: PROVIDER_FOXER_DRAFT,
  [RoleType.investor]: INVESTOR_DRAFT,
};
