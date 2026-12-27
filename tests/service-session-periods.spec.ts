import { describe, expect, it } from "vitest";
import { BillingRate } from "@prisma/client";
import { sessionPeriods } from "../src/modules/service-booking/service-sessions";

/**
 * api#916: weekly and longer rates share a period between the sessions that
 * fall in it; hourly and daily rates still count each session on its own.
 */
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const T0 = Date.UTC(2027, 2, 1);
const s = (day: number, hours: number, fromHour = 18) => ({
  startAt: new Date(T0 + day * DAY + fromHour * HOUR),
  endAt: new Date(T0 + day * DAY + (fromHour + hours) * HOUR),
});

describe("sessionPeriods", () => {
  it("counts three short sessions in one week as one week", () => {
    expect(
      sessionPeriods([s(0, 2), s(2, 2), s(5, 2)], BillingRate.weekly),
    ).toBe(1);
  });

  it("starts a new week where the first uncovered session starts", () => {
    // Day 0's week ends at day 7, 18:00: day 7 at 18:00 falls in the next.
    expect(sessionPeriods([s(0, 2), s(7, 2)], BillingRate.weekly)).toBe(2);
    expect(sessionPeriods([s(0, 2), s(6, 2)], BillingRate.weekly)).toBe(1);
    expect(
      sessionPeriods([s(0, 2), s(10, 2), s(15, 2)], BillingRate.weekly),
    ).toBe(2);
  });

  it("carries a session that crosses a period's end into the next period", () => {
    // 6 days from day 4: three of them are past the first week.
    expect(sessionPeriods([s(0, 2), s(4, 6 * 24)], BillingRate.weekly)).toBe(2);
    // Ending exactly where the week ends needs no second week.
    expect(
      sessionPeriods(
        [s(0, 2), { startAt: s(3, 1).startAt, endAt: s(7, 0).startAt }],
        BillingRate.weekly,
      ),
    ).toBe(1);
  });

  it("carries on from the covered end, not from an overlapping session's start", () => {
    // Week 1 ends at day 7, 18:00; the long session's rest (to day 10) takes
    // week 2, to day 14, which covers day 12. Restarting at day 4 would give 3.
    expect(
      sessionPeriods([s(0, 2), s(4, 6 * 24), s(12, 2)], BillingRate.weekly),
    ).toBe(2);
  });

  it("puts a session of no length in the period it falls in", () => {
    expect(sessionPeriods([s(0, 2), s(3, 0)], BillingRate.weekly)).toBe(1);
    // Exactly at the week's end: that instant belongs to the next week.
    expect(
      sessionPeriods(
        [s(0, 2), { startAt: s(7, 0).startAt, endAt: s(7, 0).startAt }],
        BillingRate.weekly,
      ),
    ).toBe(2);
  });

  it("orders the sessions itself", () => {
    expect(
      sessionPeriods([s(15, 2), s(0, 2), s(10, 2)], BillingRate.weekly),
    ).toBe(2);
  });

  it("prices one session exactly as before", () => {
    for (const rate of [BillingRate.weekly, BillingRate.monthly]) {
      expect(sessionPeriods([s(0, 2)], rate)).toBe(1);
    }
    expect(sessionPeriods([s(0, 10 * 24)], BillingRate.weekly)).toBe(2);
    expect(sessionPeriods([s(0, 31 * 24)], BillingRate.monthly)).toBe(2);
    expect(sessionPeriods([s(0, 0)], BillingRate.weekly)).toBe(1);
  });

  it("groups by 30-day months and 365-day years", () => {
    expect(
      sessionPeriods([s(0, 2), s(20, 2), s(29, 2)], BillingRate.monthly),
    ).toBe(1);
    expect(sessionPeriods([s(0, 2), s(30, 2)], BillingRate.monthly)).toBe(2);
    expect(
      sessionPeriods([s(0, 2), s(200, 2), s(364, 2)], BillingRate.yearly),
    ).toBe(1);
    expect(sessionPeriods([s(0, 2), s(365, 2)], BillingRate.yearly)).toBe(2);
  });

  it("still counts hourly and daily sessions one by one", () => {
    expect(sessionPeriods([s(0, 2), s(0, 2, 8)], BillingRate.daily)).toBe(2);
    expect(sessionPeriods([s(0, 4), s(2, 4)], BillingRate.hourly)).toBe(8);
    expect(sessionPeriods([s(0, 4), s(2, 4)], BillingRate.one_time)).toBe(1);
  });
});
