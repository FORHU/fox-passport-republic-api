import { describe, it, expect } from "vitest";
import {
  bookingNotOpenMessage,
  bookingWindowDecision,
  bookingWindowProblem,
  windowNeedsIdentity,
} from "../src/modules/booking/booking-window";

/**
 * A package's booking windows (api#675), the pure rule: Citizens with a
 * verified identity book from `priorityOpenAt`, everyone from `publicOpenAt`.
 * No window: open to everyone, as before. Times are UTC.
 */

const PRIORITY = new Date("2027-03-01T00:00:00Z");
const PUBLIC = new Date("2027-03-08T00:00:00Z");
const BOTH = { priorityOpenAt: PRIORITY, publicOpenAt: PUBLIC };
const at = (iso: string) => new Date(iso);

const BEFORE_PRIORITY = at("2027-02-28T23:59:59Z");
const IN_PRIORITY = at("2027-03-04T12:00:00Z");
const AFTER_PUBLIC = at("2027-03-09T00:00:00Z");

describe("bookingWindowDecision", () => {
  it("leaves a package with no window open to everyone", () => {
    expect(bookingWindowDecision({}, false, IN_PRIORITY)).toEqual({
      open: true,
    });
    expect(
      bookingWindowDecision(
        { priorityOpenAt: null, publicOpenAt: null },
        false,
        IN_PRIORITY,
      ),
    ).toEqual({ open: true });
  });

  it("opens to everyone from the public date, verified or not", () => {
    for (const verified of [true, false]) {
      expect(bookingWindowDecision(BOTH, verified, AFTER_PUBLIC)).toEqual({
        open: true,
      });
      // The boundary instant is already open.
      expect(bookingWindowDecision(BOTH, verified, PUBLIC)).toEqual({
        open: true,
      });
    }
  });

  it("opens the priority window to a verified Citizen only", () => {
    expect(bookingWindowDecision(BOTH, true, IN_PRIORITY)).toEqual({
      open: true,
    });
    expect(bookingWindowDecision(BOTH, true, PRIORITY)).toEqual({
      open: true,
    });
    expect(bookingWindowDecision(BOTH, false, IN_PRIORITY)).toEqual({
      open: false,
      opensAt: PUBLIC,
      verifiedOnlyNow: true,
    });
  });

  it("keeps everyone out before the priority date, each told their own date", () => {
    expect(bookingWindowDecision(BOTH, true, BEFORE_PRIORITY)).toEqual({
      open: false,
      opensAt: PRIORITY,
      verifiedOnlyNow: false,
    });
    expect(bookingWindowDecision(BOTH, false, BEFORE_PRIORITY)).toEqual({
      open: false,
      opensAt: PUBLIC,
      verifiedOnlyNow: false,
    });
  });

  it("with only a public date, keeps everyone out until it, verified or not", () => {
    const window = { publicOpenAt: PUBLIC };
    for (const verified of [true, false]) {
      expect(bookingWindowDecision(window, verified, IN_PRIORITY)).toEqual({
        open: false,
        opensAt: PUBLIC,
        verifiedOnlyNow: false,
      });
    }
  });

  it("reads ISO strings, as a cached package returns its dates", () => {
    const cached = {
      priorityOpenAt: PRIORITY.toISOString(),
      publicOpenAt: PUBLIC.toISOString(),
    };
    expect(bookingWindowDecision(cached, true, IN_PRIORITY)).toEqual({
      open: true,
    });
    expect(bookingWindowDecision(cached, false, IN_PRIORITY)).toMatchObject({
      open: false,
    });
  });
});

describe("windowNeedsIdentity", () => {
  it("asks for the identity only while the priority window decides", () => {
    expect(windowNeedsIdentity({}, IN_PRIORITY)).toBe(false);
    expect(windowNeedsIdentity({ publicOpenAt: PUBLIC }, IN_PRIORITY)).toBe(
      false,
    );
    expect(windowNeedsIdentity(BOTH, AFTER_PUBLIC)).toBe(false);
    expect(windowNeedsIdentity(BOTH, IN_PRIORITY)).toBe(true);
    expect(windowNeedsIdentity(BOTH, BEFORE_PRIORITY)).toBe(true);
  });
});

describe("bookingWindowProblem", () => {
  it("accepts no window, a public date alone, and a priority date before the public one", () => {
    expect(bookingWindowProblem({})).toBeNull();
    expect(
      bookingWindowProblem({ priorityOpenAt: null, publicOpenAt: null }),
    ).toBeNull();
    expect(bookingWindowProblem({ publicOpenAt: PUBLIC })).toBeNull();
    expect(bookingWindowProblem(BOTH)).toBeNull();
  });

  it("refuses a priority date without a public date", () => {
    expect(bookingWindowProblem({ priorityOpenAt: PRIORITY })).toMatch(
      /needs a public opening date/,
    );
    expect(
      bookingWindowProblem({ priorityOpenAt: PRIORITY, publicOpenAt: null }),
    ).toMatch(/needs a public opening date/);
  });

  it("refuses a public date on or before the priority date", () => {
    expect(
      bookingWindowProblem({ priorityOpenAt: PUBLIC, publicOpenAt: PRIORITY }),
    ).toMatch(/must be after the priority/);
    expect(
      bookingWindowProblem({ priorityOpenAt: PUBLIC, publicOpenAt: PUBLIC }),
    ).toMatch(/must be after the priority/);
  });
});

describe("bookingNotOpenMessage", () => {
  it("tells an unverified Citizen in the priority window who can book now", () => {
    expect(
      bookingNotOpenMessage({
        open: false,
        opensAt: PUBLIC,
        verifiedOnlyNow: true,
      }),
    ).toBe(
      "Bookings are open to Citizens with a verified ID now, and to everyone from Mar 8, 2027, 12:00 AM UTC.",
    );
  });

  it("tells everyone else when their bookings open, in UTC", () => {
    expect(
      bookingNotOpenMessage({
        open: false,
        opensAt: PRIORITY,
        verifiedOnlyNow: false,
      }),
    ).toBe("Bookings for you open on Mar 1, 2027, 12:00 AM UTC.");
  });
});
