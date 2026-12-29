import { describe, it, expect, vi } from "vitest";
import {
  closedDayHitsRange,
  closedDayKeys,
  closedWeekdays,
  weeklyHoursProblem,
} from "../src/modules/availability/blocked-days";
import AvailabilitySvc from "../src/modules/availability/availability.service";
import { AvailabilityConflictError } from "../src/modules/availability/availability.types";

const at = (iso: string) => new Date(iso);
// 2026-12-05 is a Saturday, 2026-12-06 a Sunday, 2026-12-07 a Monday.
const CLOSED_SUNDAY = {
  weekly: { sun: null, mon: { open: "09:00", close: "22:00" } },
};

describe("weekly opening hours (api#549)", () => {
  it("is open every day when there are no hours", () => {
    expect(closedWeekdays(null).size).toBe(0);
    expect(closedWeekdays({}).size).toBe(0);
    // Venue builder items stored here before keep working.
    expect(
      closedWeekdays({ studioResources: { includedItems: [] } }).size,
    ).toBe(0);
  });

  it("closes only the days set to null", () => {
    expect([...closedWeekdays(CLOSED_SUNDAY)]).toEqual([0]);
  });

  it("checks the format", () => {
    expect(weeklyHoursProblem(undefined)).toBeNull();
    expect(weeklyHoursProblem(CLOSED_SUNDAY.weekly)).toBeNull();
    expect(weeklyHoursProblem({ funday: null })).toMatch(/not a day/);
    expect(
      weeklyHoursProblem({ mon: { open: "9am", close: "22:00" } }),
    ).toMatch(/HH:MM/);
    expect(
      weeklyHoursProblem({ mon: { open: "22:00", close: "09:00" } }),
    ).toMatch(/before it closes/);
    expect(weeklyHoursProblem([])).toMatch(/days of the week/);
  });

  it("says whether a range touches a closed day", () => {
    const closed = closedWeekdays(CLOSED_SUNDAY);
    expect(
      closedDayHitsRange(
        closed,
        at("2026-12-06T10:00:00+08:00"),
        at("2026-12-06T12:00:00+08:00"),
      ),
    ).toBe(true);
    expect(
      closedDayHitsRange(
        closed,
        at("2026-12-05T20:00:00+08:00"),
        at("2026-12-06T02:00:00+08:00"),
      ),
    ).toBe(true);
    expect(
      closedDayHitsRange(
        closed,
        at("2026-12-07T10:00:00+08:00"),
        at("2026-12-07T12:00:00+08:00"),
      ),
    ).toBe(false);
    // Ends exactly as Sunday begins: Sunday is not touched.
    expect(
      closedDayHitsRange(
        closed,
        at("2026-12-05T20:00:00+08:00"),
        at("2026-12-06T00:00:00+08:00"),
      ),
    ).toBe(false);
  });

  it("lists closed days in a window", () => {
    const closed = closedWeekdays(CLOSED_SUNDAY);
    expect(
      closedDayKeys(
        closed,
        at("2026-12-01T00:00:00Z"),
        at("2026-12-21T00:00:00Z"),
      ),
    ).toEqual(["2026-12-06", "2026-12-13", "2026-12-20"]);
  });

  describe("when booking a venue", () => {
    const txWith = (operatingHours: unknown) => ({
      $executeRaw: vi.fn(async () => 1),
      venue: {
        findUniqueOrThrow: vi.fn(async () => ({
          blockedDates: [],
          operatingHours,
        })),
      },
      eventVenueTransaction: { findFirst: vi.fn(async () => null) },
    });
    const reserve = (
      tx: ReturnType<typeof txWith>,
      start: string,
      end: string,
    ) =>
      AvailabilitySvc.reserve(tx as never, [
        {
          kind: "venue",
          itemId: "v1",
          dateRange: { start: at(start), end: at(end) },
        },
      ]);

    it("refuses a booking that includes a closed weekday", async () => {
      await expect(
        reserve(
          txWith(CLOSED_SUNDAY),
          "2026-12-05T20:00:00+08:00",
          "2026-12-06T04:00:00+08:00",
        ),
      ).rejects.toBeInstanceOf(AvailabilityConflictError);
    });

    it("allows open days, and any day when no hours are set", async () => {
      await expect(
        reserve(
          txWith(CLOSED_SUNDAY),
          "2026-12-07T10:00:00+08:00",
          "2026-12-07T14:00:00+08:00",
        ),
      ).resolves.toBeUndefined();
      await expect(
        reserve(
          txWith(null),
          "2026-12-06T10:00:00+08:00",
          "2026-12-06T14:00:00+08:00",
        ),
      ).resolves.toBeUndefined();
    });
  });
});
