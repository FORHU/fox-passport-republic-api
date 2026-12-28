import { describe, expect, it } from "vitest";
import { Prisma } from "@prisma/client";
import {
  amountsOf,
  originalPriceLines,
  priceBookingChange,
  stillBookedShare,
  type BookedScope,
  type CurrentOffer,
  type PriceLineTerms,
  type StoredPriceLine,
} from "../src/modules/pricing/booking-price-lines";

/**
 * api#851: an accepted purchase is never priced again. Additions cost today's
 * price and percentage fee, with no second fixed fee and no discount; what is
 * taken off comes back at the price paid for it.
 */

const D = (n: number) => new Prisma.Decimal(n);
const DAY = 86_400_000;
const HOUR = 3_600_000;
const T0 = Date.UTC(2027, 0, 10);
const scope = (
  days: number,
  extra: Partial<BookedScope> = {},
): BookedScope => ({
  startAt: new Date(T0),
  endAt: new Date(T0 + days * DAY),
  quantity: 1,
  guestCount: 1,
  ...extra,
});

let clock = 0;
const store = (lines: PriceLineTerms[]): StoredPriceLine[] => {
  clock += 1000;
  return lines.map((l, i) => ({
    ...l,
    id: `l${clock}-${i}`,
    createdAt: new Date(clock),
  }));
};

/** Gear at 1,000 a day, 5% + 50 fixed, 10% off: 2 days × 2 units. */
const gear = (over: Partial<Parameters<typeof originalPriceLines>[0]> = {}) =>
  store(
    originalPriceLines({
      itemsTotal: 4000,
      discountAmount: 400,
      platformFeeAmount: 230, // 3,600 × 5% + 50
      totalAmount: 3830,
      feePercent: 5,
      fixedFee: 50,
      unitPrice: 1000,
      billingRate: "daily",
      units: 4,
      ...over,
    }),
  );
const offer = (price: number, billingRate = "daily"): CurrentOffer => ({
  price: D(price),
  billingRate,
});
const change = (
  lines: StoredPriceLine[],
  current: BookedScope,
  proposed: BookedScope,
  o: CurrentOffer,
  more: { feePercent?: number; refundPercent?: number } = {},
) =>
  priceBookingChange({
    kind: "item",
    lines,
    current,
    proposed,
    offer: o,
    feePercent: 5,
    refundPercent: 100,
    ...more,
  });

describe("originalPriceLines", () => {
  it("adds up to the stored total whatever each part rounds to", () => {
    const lines = originalPriceLines({
      itemsTotal: 1333.335,
      discountAmount: 33.333,
      platformFeeAmount: 65.0001,
      totalAmount: 1365.0021,
      feePercent: 5,
      fixedFee: 0,
      unitPrice: 333.33,
      billingRate: "daily",
      units: 3,
      includedGuests: 100,
      extraGuests: { unitPrice: 11.11, units: 30 },
    });
    expect(lines.map((l) => l.item)).toEqual(["base", "extra_guest"]);
    const sum = amountsOf(lines);
    expect(sum.total.toNumber()).toBe(1365);
    expect(sum.items.minus(sum.discount).plus(sum.platformFee)).toEqual(
      sum.total,
    );
  });
});

describe("priceBookingChange: gear and services", () => {
  const two = scope(2, { quantity: 2 });

  it("is free when nothing that is priced changes, however the listing moved", () => {
    const out = change(gear(), two, two, offer(9999, "hourly"));
    expect(out.lines).toEqual([]);
    expect(out.delta.toNumber()).toBe(0);
  });

  it("is free to move the same length of time to other dates", () => {
    const moved = {
      ...two,
      startAt: new Date(T0 + 30 * DAY),
      endAt: new Date(T0 + 32 * DAY),
    };
    expect(change(gear(), two, moved, offer(1500)).delta.toNumber()).toBe(0);
  });

  it("charges an added day at today's price and fee, with no fixed fee or discount", () => {
    const out = change(gear(), two, scope(3, { quantity: 2 }), offer(1500), {
      feePercent: 8,
    });
    expect(out.lines).toHaveLength(1);
    const [line] = out.lines;
    expect(line.kind).toBe("addition");
    expect(line.units.toNumber()).toBe(2); // one day × two units
    expect(line.itemsAmount.toNumber()).toBe(3000);
    expect(line.platformFeeAmount.toNumber()).toBe(240);
    expect(line.fixedFeeAmount.toNumber()).toBe(0);
    expect(line.discountAmount.toNumber()).toBe(0);
    expect(out.delta.toNumber()).toBe(3240);
  });

  it("charges added units for every day booked", () => {
    const out = change(gear(), two, scope(2, { quantity: 3 }), offer(1500));
    expect(out.lines[0].units.toNumber()).toBe(2);
    expect(out.delta.toNumber()).toBe(3150);
  });

  it("charges both added days and added units once", () => {
    // 3 × 3 = 9 unit-days, 4 already bought.
    const out = change(gear(), two, scope(3, { quantity: 3 }), offer(1000));
    expect(out.lines[0].units.toNumber()).toBe(5);
  });

  it("charges only the added hours of an hourly service", () => {
    const hours = (n: number) => ({
      ...scope(0),
      endAt: new Date(T0 + n * HOUR),
    });
    const lines = gear({
      itemsTotal: 1500,
      discountAmount: 0,
      platformFeeAmount: 75,
      totalAmount: 1575,
      fixedFee: 0,
      unitPrice: 500,
      billingRate: "hourly",
      units: 3,
    });
    const out = change(lines, hours(3), hours(5), offer(600, "hourly"));
    expect(out.lines[0].units.toNumber()).toBe(2);
    expect(out.delta.toNumber()).toBe(1260);
  });

  it("charges nothing more for a longer one-time booking", () => {
    const lines = gear({ billingRate: "one_time", units: 2, unitPrice: 2000 });
    expect(
      change(
        lines,
        two,
        scope(5, { quantity: 2 }),
        offer(9000, "one_time"),
      ).delta.toNumber(),
    ).toBe(0);
  });

  it("charges nothing for more units or more time on flat-rate gear (api#859)", () => {
    const lines = gear({ billingRate: "flat", units: 1, unitPrice: 4000 });
    for (const proposed of [
      scope(2, { quantity: 9 }),
      scope(6, { quantity: 2 }),
      scope(1, { quantity: 1 }),
    ]) {
      const out = change(lines, two, proposed, offer(9000, "flat"));
      expect(out.lines).toEqual([]);
      expect(out.delta.toNumber()).toBe(0);
    }
  });

  it("doesn't charge again for flat-rate pieces when the listing became daily (api#859)", () => {
    const lines = gear({ billingRate: "flat", units: 1, unitPrice: 4000 });
    // The same two pieces for the same two days: nothing to pay.
    const same = change(
      lines,
      two,
      scope(2, { quantity: 2 }),
      offer(500, "daily"),
    );
    expect(same.delta.toNumber()).toBe(0);
    // Three more pieces: only those, for the two days, at today's rate.
    const more = change(
      lines,
      two,
      scope(2, { quantity: 5 }),
      offer(500, "daily"),
    );
    expect(more.lines[0].units.toNumber()).toBe(6);
    expect(more.lines[0].billingRate).toBe("daily");
  });

  it("counts only the added time when the listing changed its billing unit", () => {
    // Bought per day, now per hour: one more day is 24 hours × 2 units.
    const out = change(
      gear(),
      two,
      scope(3, { quantity: 2 }),
      offer(100, "hourly"),
    );
    expect(out.lines[0].units.toNumber()).toBe(48);
    expect(out.lines[0].billingRate).toBe("hourly");
  });

  it("gives back a removed unit at its own price, less its discount, keeping the fixed fee", () => {
    const out = change(gear(), two, scope(2), offer(9999));
    const [line] = out.lines;
    expect(line.kind).toBe("reduction");
    expect(line.units.toNumber()).toBe(-2);
    // Half of 4,000 - 400 + 180.
    expect(line.itemsAmount.toNumber()).toBe(-2000);
    expect(line.discountAmount.toNumber()).toBe(-200);
    expect(line.platformFeeAmount.toNumber()).toBe(-90);
    expect(out.delta.toNumber()).toBe(-1890);
  });

  it("applies the cancellation policy to what is taken off", () => {
    const out = change(gear(), two, scope(2), offer(9999), {
      refundPercent: 50,
    });
    expect(out.delta.toNumber()).toBe(-945);
    const none = change(gear(), two, scope(2), offer(9999), {
      refundPercent: 0,
    });
    expect(none.delta.toNumber()).toBe(0);
    // Still recorded, so the unit can't be given back twice.
    expect(none.lines[0].units.toNumber()).toBe(-2);
  });

  it("takes from the latest purchase first, then the one before it", () => {
    const lines = gear();
    const added = change(lines, two, scope(3, { quantity: 2 }), offer(1500));
    const all = [...lines, ...store(added.lines)];
    // 3 days × 2 down to 1 day × 2: 2 units at 1,500, then 2 at 1,000.
    const out = change(
      all,
      scope(3, { quantity: 2 }),
      scope(1, { quantity: 2 }),
      offer(7000),
    );
    expect(out.lines.map((l) => l.unitPrice.toNumber())).toEqual([1500, 1000]);
    expect(out.lines.map((l) => l.reversesId)).toEqual([all[1].id, all[0].id]);
    expect(out.delta.toNumber()).toBe(-(3150 + 1890));
  });

  it("adds and removes in one change without repricing what stays", () => {
    // 2 days × 2 to 1 day × 3: keeps 2, removes 2, adds 1.
    const out = change(gear(), two, scope(1, { quantity: 3 }), offer(1500));
    expect(out.addedTotal.toNumber()).toBe(1575);
    expect(out.refundTotal.toNumber()).toBe(1890);
    expect(out.delta.toNumber()).toBe(-315);
  });

  it("refuses to shrink a booking bought under two billing units", () => {
    const lines = gear();
    const added = change(
      lines,
      two,
      scope(3, { quantity: 2 }),
      offer(100, "hourly"),
    );
    expect(() =>
      change(
        [...lines, ...store(added.lines)],
        scope(3, { quantity: 2 }),
        scope(1, { quantity: 2 }),
        offer(100, "hourly"),
      ),
    ).toThrow(/two different billing units/);
  });

  it("refuses an end before the start", () => {
    expect(() => change(gear(), two, scope(-1), offer(1000))).toThrow(
      /end can't be before/,
    );
  });
});

describe("priceBookingChange: venues", () => {
  /** 2 days at 10,000, 100 guests included, 120 booked at 50 a head a day. */
  const hall = () =>
    store(
      originalPriceLines({
        itemsTotal: 22000,
        discountAmount: 0,
        platformFeeAmount: 1100,
        totalAmount: 23100,
        feePercent: 5,
        fixedFee: 0,
        unitPrice: 10000,
        billingRate: "daily",
        units: 2,
        includedGuests: 100,
        extraGuests: { unitPrice: 50, units: 40 },
      }),
    );
  const venue = (over: Partial<CurrentOffer> = {}): CurrentOffer => ({
    price: D(12000),
    billingRate: "daily",
    capacity: 100,
    extraGuestRate: D(80),
    ...over,
  });
  const venueChange = (
    current: BookedScope,
    proposed: BookedScope,
    o = venue(),
    lines = hall(),
  ) =>
    priceBookingChange({
      kind: "venue",
      lines,
      current,
      proposed,
      offer: o,
      feePercent: 5,
      refundPercent: 100,
    });
  const booked = scope(2, { guestCount: 120 });
  const units = (out: ReturnType<typeof venueChange>) =>
    out.lines.map((l) => [l.kind, l.item, l.units.toNumber()]);

  it("charges only the added extra guests, for every day booked", () => {
    const out = venueChange(booked, scope(2, { guestCount: 130 }));
    expect(units(out)).toEqual([["addition", "extra_guest", 20]]);
    expect(out.delta.toNumber()).toBe(1680); // 20 × 80 + 5%
  });

  it("charges an added day with its extra guests at today's rates", () => {
    const out = venueChange(booked, scope(3, { guestCount: 120 }));
    expect(units(out)).toEqual([
      ["addition", "base", 1],
      ["addition", "extra_guest", 20],
    ]);
    expect(out.addedTotal.toNumber()).toBe(14280); // (12,000 + 1,600) × 1.05
  });

  it("charges nothing for guests the venue has room for", () => {
    const lines = store(
      originalPriceLines({
        itemsTotal: 20000,
        discountAmount: 0,
        platformFeeAmount: 1000,
        totalAmount: 21000,
        feePercent: 5,
        fixedFee: 0,
        unitPrice: 10000,
        billingRate: "daily",
        units: 2,
        includedGuests: 100,
      }),
    );
    const out = venueChange(
      scope(2, { guestCount: 60 }),
      scope(2, { guestCount: 100 }),
      venue(),
      lines,
    );
    expect(out.delta.toNumber()).toBe(0);
  });

  it("doesn't charge people already booked when the venue lowers its capacity", () => {
    const out = venueChange(
      booked,
      scope(2, { guestCount: 121 }),
      venue({ capacity: 50 }),
    );
    expect(units(out)).toEqual([["addition", "extra_guest", 2]]);
  });

  it("gives back removed extra guests at the rate they paid", () => {
    const out = venueChange(booked, scope(2, { guestCount: 110 }));
    expect(units(out)).toEqual([["reduction", "extra_guest", -20]]);
    expect(out.delta.toNumber()).toBe(-1050); // 20 × 50 + 5%
  });

  it("gives back a removed day with its extra guests", () => {
    const out = venueChange(booked, scope(1, { guestCount: 120 }));
    expect(units(out)).toEqual([
      ["reduction", "base", -1],
      ["reduction", "extra_guest", -20],
    ]);
    expect(out.delta.toNumber()).toBe(-11550);
  });

  it("refuses more guests than a venue without an extra-guest rate takes", () => {
    expect(() =>
      venueChange(
        booked,
        scope(2, { guestCount: 121 }),
        venue({ extraGuestRate: null }),
      ),
    ).toThrow(/only accommodates 100 guests/);
  });
});

describe("cancelling a booking that was made smaller first", () => {
  it("gives back no more than cancelling it outright", () => {
    const bought = gear(); // 3,830
    const smaller = change(
      bought,
      scope(2, { quantity: 2 }),
      scope(1, { quantity: 1 }),
      offer(1000),
      { refundPercent: 50 },
    );
    const lines = [...bought, ...store(smaller.lines)];
    const left = amountsOf(lines).total;
    const cancelled = left.mul(stillBookedShare(lines)).mul(0.5);
    expect(smaller.refundTotal.plus(cancelled).toNumber()).toBeCloseTo(1915, 2);
  });

  it("counts everything for a booking that was never made smaller", () => {
    expect(stillBookedShare(gear()).toNumber()).toBe(1);
  });
});

describe("refund parts (api#910)", () => {
  /** Three hourly evenings of 4 hours at 100, no fee or discount. */
  const evenings = () =>
    store(
      originalPriceLines({
        itemsTotal: 1200,
        discountAmount: 0,
        platformFeeAmount: 0,
        totalAmount: 1200,
        feePercent: 0,
        fixedFee: 0,
        unitPrice: 100,
        billingRate: "hourly",
        units: 12,
      }),
    );
  const at = (day: number, hour: number) =>
    new Date(T0 + day * DAY + hour * HOUR);
  const sessions = (...days: number[]) =>
    days.map((d) => ({ startAt: at(d, 18), endAt: at(d, 22) }));
  const scoped = (...days: number[]): BookedScope => ({
    startAt: at(days[0], 18),
    endAt: at(days[days.length - 1], 22),
    quantity: 1,
    guestCount: 1,
    sessions: sessions(...days),
  });

  it("gives each removed session back at its own percent", () => {
    const priced = priceBookingChange({
      kind: "item",
      lines: evenings(),
      current: scoped(1, 3, 5),
      proposed: scoped(1),
      offer: offer(100, "hourly"),
      feePercent: 0,
      refundPercent: 0,
      refundParts: [
        { weight: 4 * HOUR, refundPercent: 50 },
        { weight: 4 * HOUR, refundPercent: 100 },
      ],
    });
    const back = priced.lines.filter((l) => l.kind === "reduction");
    expect(
      back.map((l) => [l.units.toNumber(), l.refundPercent?.toNumber()]),
    ).toEqual([
      [-4, 50],
      [-4, 100],
    ]);
    // 200 + 400, never more than was paid for the eight hours.
    expect(priced.refundTotal.toNumber()).toBe(600);
  });

  it("never gives back more of a purchase than is left of it", () => {
    const lines = evenings();
    const priced = priceBookingChange({
      kind: "item",
      lines,
      current: scoped(1, 3, 5),
      proposed: scoped(1),
      offer: offer(100, "hourly"),
      feePercent: 0,
      refundPercent: 0,
      refundParts: [
        { weight: 1, refundPercent: 100 },
        { weight: 1, refundPercent: 100 },
      ],
    });
    const taken = priced.lines
      .filter((l) => l.reversesId === lines[0].id)
      .reduce((sum, l) => sum + l.units.toNumber(), 0);
    expect(taken).toBe(-8);
    expect(priced.refundTotal.toNumber()).toBe(800);
  });

  it("uses the one percent when no part is given", () => {
    const priced = priceBookingChange({
      kind: "item",
      lines: evenings(),
      current: scoped(1, 3, 5),
      proposed: scoped(1, 3),
      offer: offer(100, "hourly"),
      feePercent: 0,
      refundPercent: 25,
    });
    expect(priced.refundTotal.toNumber()).toBe(100);
  });
});
