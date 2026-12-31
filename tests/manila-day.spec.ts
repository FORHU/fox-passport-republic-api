import { describe, expect, it, vi } from "vitest";
import {
  blockedDayHitsRange,
  closedDayHitsRange,
  closedDayKeys,
} from "../src/modules/availability/blocked-days";
import VenueRepo from "../src/modules/venue/venue.repository";
import VenueSvc from "../src/modules/venue/venue.service";
import { manilaDays } from "../src/utils/manila-day";

/** What the website sends for whole days: midnight to 23:59:59, Philippine time. */
const whole = (from: string, to = from) =>
  [
    new Date(`${from}T00:00:00+08:00`),
    new Date(`${to}T23:59:59+08:00`),
  ] as const;
const stored = (day: string) => new Date(`${day}T00:00:00.000Z`);

describe("Philippine calendar days (api#1006)", () => {
  it("counts a booking from local midnight on its own days only", () => {
    expect(manilaDays(...whole("2027-01-13", "2027-01-14"))).toEqual([
      "2027-01-13",
      "2027-01-14",
    ]);
  });

  it("counts both days of an event that runs past midnight", () => {
    expect(
      manilaDays(
        new Date("2027-01-09T22:00:00+08:00"),
        new Date("2027-01-10T03:00:00+08:00"),
      ),
    ).toEqual(["2027-01-09", "2027-01-10"]);
  });

  it("leaves out the day a booking ends at midnight, and a backwards range", () => {
    const start = new Date("2027-01-13T18:00:00+08:00");
    const midnight = new Date("2027-01-14T00:00:00+08:00");
    expect(manilaDays(start, midnight)).toEqual(["2027-01-13"]);
    expect(manilaDays(start, start)).toEqual(["2027-01-13"]);
    expect(manilaDays(midnight, start)).toEqual([]);
  });

  it("takes a Sunday booking at a venue closed on Saturdays", () => {
    const saturday = new Set([6]);
    expect(closedDayHitsRange(saturday, ...whole("2027-01-17"))).toBe(false);
    expect(closedDayHitsRange(saturday, ...whole("2027-01-16"))).toBe(true);
    expect(
      closedDayKeys(saturday, ...whole("2027-01-15", "2027-01-24")),
    ).toEqual(["2027-01-16", "2027-01-23"]);
  });

  it("holds a hand-blocked day on its own date, not the day after", () => {
    const blocked = [stored("2027-01-12")];
    expect(blockedDayHitsRange(blocked, ...whole("2027-01-13"))).toBe(false);
    expect(blockedDayHitsRange(blocked, ...whole("2027-01-12"))).toBe(true);
    expect(blockedDayHitsRange(blocked, ...whole("2027-01-11"))).toBe(false);
  });

  it("lists a venue's booked and blocked days, and no day beside them", async () => {
    const [start, end] = whole("2027-01-13", "2027-01-14");
    vi.spyOn(VenueRepo, "getUnavailability").mockResolvedValue({
      blockedDates: [stored("2027-01-20")],
      operatingHours: null,
      bookedRanges: [{ start, end }],
    } as never);
    expect(
      await VenueSvc.getUnavailableDates(
        "v1",
        new Date("2027-01-01T00:00:00+08:00"),
        new Date("2027-02-01T00:00:00+08:00"),
      ),
    ).toEqual({
      dates: ["2027-01-13", "2027-01-14", "2027-01-20"],
      blockedDates: ["2027-01-20"],
    });
  });
});
