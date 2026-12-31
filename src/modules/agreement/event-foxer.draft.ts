import type { Clause } from "./agreement.content";
import type { TermDefinition } from "./agreement.terms";

/**
 * Starting text for the Event Foxer Agreement (api#941).
 *
 * DRAFT - not legal advice, needs review by a Philippine lawyer.
 *
 * Only a draft version is ever made from it, when an admin asks for one, and
 * publishing refuses it while it holds a placeholder or this mark. What nobody
 * has decided is a visible [TO BE DECIDED: ...], never a guess.
 */
export const EVENT_FOXER_DRAFT: {
  title: string;
  clauses: Clause[];
  termsDefinition: TermDefinition[];
} = {
  title:
    "Event Foxer Agreement (DRAFT - not legal advice, needs review by a Philippine lawyer)",
  clauses: [
    {
      key: "parties",
      heading: "Who this agreement is between",
      body: `This agreement is between [TO BE DECIDED: registered name, registration number and address of the company operating FoxPassport] ("FoxPassport") and the Event Foxer who accepts it ("you").

FoxPassport's admins sign as authorized representatives of the company, not in their own name.

The agreement starts when both sides have signed, and not before its effective date. It ends on its expiry date, if it has one.`,
    },
    {
      key: "roles_and_responsibilities",
      heading: "Roles and responsibilities",
      body: `You put together and run events: you create packages, choose Suppliers (venues, gear and services), answer bookings and see that each event takes place as described. The information you give about your events must be true and kept up to date.

FoxPassport runs the platform: it shows your packages, takes payment from customers, pays out what is owed and helps when something goes wrong.

[TO BE DECIDED: whether the Event Foxer is an independent contractor, and who is responsible for permits, insurance and taxes]`,
    },
    {
      key: "platform_exclusivity",
      heading: "Bookings and payments stay on FoxPassport",
      body: `Every booking that comes from FoxPassport, and every payment for it, must go through FoxPassport. You may not ask for or accept payment for such a booking anywhere else.

[TO BE DECIDED: how long this applies to a customer after their last booking, and what happens if it is broken]`,
    },
    {
      key: "platform_commission",
      heading: "Platform commission",
      body: `FoxPassport earns a commission on bookings of your events. Your rate is "Platform commission" in the commercial terms.

[TO BE DECIDED: the standard commission percentage, the amount it is worked out on, and how it relates to the platform fee per category and the processing fee customers already pay]`,
    },
    {
      key: "revenue_sharing",
      heading: "Revenue sharing",
      body: `Shares are worked out on the eligible net revenue of an event: the eligible revenue, less refunds. Each party's share is a percentage of that net amount.

Example, without fees and taxes: 100,000 of revenue less a 20,000 refund is 80,000. An investor with a 20% share receives 16,000 and the owner 64,000.

[TO BE DECIDED: which amounts count as eligible revenue, and how fees and taxes are taken off]`,
    },
    {
      key: "refund_liability",
      heading: "Who bears a refund",
      body: `A refund reduces the eligible net revenue, so everyone with a share bears it in proportion to their share.

The package owner bears the cost of what Suppliers have to be paid to fulfil the event.

Refunds are made through FoxPassport only.

[TO BE DECIDED: how an amount already paid out is recovered, and any cap on liability]`,
    },
    {
      key: "cancellation",
      heading: "Cancellation",
      body: `If a customer cancels, the cancellation policy shown when they booked decides what they get back.

If you cancel, you must do it through FoxPassport and as early as you can.

[TO BE DECIDED: what the customer receives when the Event Foxer cancels, the notice period, and any charge to the Event Foxer]`,
    },
    {
      key: "supplier_replacement",
      heading: "Replacing a Supplier",
      body: `If a Supplier withdraws from a booked event, you look for a suitable replacement and propose it through FoxPassport. The customer decides whether to accept it.

The package owner bears the Supplier fulfilment costs, including those of a replacement.

[TO BE DECIDED: the time allowed to find a replacement, and what happens when the original Supplier was at fault]`,
    },
    {
      key: "payout_settlement",
      heading: "Payouts",
      body: `FoxPassport pays you after the event is completed, through the payout account you set up. The waiting time is "Days before payout" in the commercial terms.

FoxPassport may hold a payout while a refund, a dispute or a fraud concern about it is open, and may adjust it for refunds.

[TO BE DECIDED: the standard number of days before payout, the longest time a payout can be held, and how a negative balance is settled]`,
    },
    {
      key: "dispute_resolution",
      heading: "Disputes",
      body: `Raise a problem with a booking through FoxPassport first. An admin looks at what both sides provide and gives a decision with reasons.

[TO BE DECIDED: time limits for raising and deciding a dispute, how a decision can be appealed, governing law, and the venue for court cases or arbitration]`,
    },
    {
      key: "fraud_and_violations",
      heading: "Fraud and violations",
      body: `FoxPassport may suspend or end your Event Foxer role for fraud, false information, taking payments outside FoxPassport, or serious or repeated breaches of this agreement. You are told the reason and can answer it.

[TO BE DECIDED: the steps and time limits before a suspension or termination, and any penalties]`,
    },
    {
      key: "termination",
      heading: "Ending this agreement",
      body: `Either side may end this agreement by giving notice. The length is "Notice to end the agreement" in the commercial terms.

Bookings already made keep the terms they were made under. Refunds, payouts and other amounts still owed are settled after the agreement ends.

[TO BE DECIDED: the standard notice period, when it can end at once, and who completes events already booked]`,
    },
    {
      key: "amendments",
      heading: "Changes to this agreement",
      body: `A change is a new version that both sides sign. A signed agreement is never edited. Until you accept a change, the agreement you signed stays in force.

[TO BE DECIDED: how much notice is given of a change, and what happens if a mandatory change is not accepted]`,
    },
  ],
  termsDefinition: [
    {
      key: "platformCommissionPercent",
      label: "Platform commission",
      type: "percentage",
      required: true,
    },
    {
      key: "payoutDays",
      label: "Days before payout",
      type: "integer",
      required: true,
    },
    {
      key: "terminationNoticeDays",
      label: "Notice to end the agreement (days)",
      type: "integer",
      required: true,
    },
    {
      key: "specialConditions",
      label: "Special conditions",
      type: "text",
      required: false,
    },
  ],
};
