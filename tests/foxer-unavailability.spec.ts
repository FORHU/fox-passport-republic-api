import { describe, it, expect, vi } from "vitest";

/**
 * Days a Foxer marked themselves unavailable (`FoxerUnavailability`): stored
 * as inclusive calendar dates, compared with bookings by UTC day.
 */

vi.mock("../src/utils/prisma", () => ({
  connectToPrisma: vi.fn(async () => {}),
  prisma: {},
}));

import {
  assertFoxerNotBlocked,
  blockedDayKeys,
  findBlockedRanges,
  findFoxerBookedDays,
} from "../src/modules/availability/foxer-unavailability";

const d = (iso: string) => new Date(iso);
const day = (key: string) => d(`${key}T00:00:00.000Z`);

const fakeDb = (rows: unknown[] = []) => {
  const findMany = vi.fn(async () => rows);
  return { db: { foxerUnavailability: { findMany } } as never, findMany };
};

describe("blockedDayKeys", () => {
  it("lists every day of an inclusive range, its last day included", () => {
    expect(
      blockedDayKeys([
        { startDate: day("2027-06-12"), endDate: day("2027-06-14") },
      ]),
    ).toEqual(["2027-06-12", "2027-06-13", "2027-06-14"]);
  });

  it("lists a one-day range once", () => {
    expect(
      blockedDayKeys([
        { startDate: day("2027-06-12"), endDate: day("2027-06-12") },
      ]),
    ).toEqual(["2027-06-12"]);
  });

  it("clips to the window asked for and merges overlaps", () => {
    expect(
      blockedDayKeys(
        [
          { startDate: day("2027-05-30"), endDate: day("2027-06-02") },
          { startDate: day("2027-06-02"), endDate: day("2027-06-03") },
          { startDate: day("2027-07-01"), endDate: day("2027-07-31") },
        ],
        { from: "2027-06-01", to: "2027-06-30" },
      ),
    ).toEqual(["2027-06-01", "2027-06-02", "2027-06-03"]);
  });
});

describe("findBlockedRanges", () => {
  it("asks for ranges touching every Philippine day the booking touches", async () => {
    const { db, findMany } = fakeDb();
    await findBlockedRanges(
      db,
      "u1",
      d("2027-06-10T18:00:00+08:00"),
      d("2027-06-12T02:00:00+08:00"),
    );
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          userId: "u1",
          startDate: { lte: day("2027-06-12") },
          endDate: { gte: day("2027-06-10") },
        },
      }),
    );
  });

  it("doesn't count the next day for a booking ending at midnight", async () => {
    const { db, findMany } = fakeDb();
    await findBlockedRanges(
      db,
      "u1",
      d("2027-06-10T18:00:00+08:00"),
      d("2027-06-11T00:00:00+08:00"),
    );
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          startDate: { lte: day("2027-06-10") },
        }),
      }),
    );
  });
});

describe("assertFoxerNotBlocked", () => {
  it("refuses with 409 AVAILABILITY_CONFLICT on a blocked day", async () => {
    const { db } = fakeDb([{ id: "r1" }]);
    await expect(
      assertFoxerNotBlocked(db, "u1", day("2027-06-12"), day("2027-06-12")),
    ).rejects.toMatchObject({ status: 409, code: "AVAILABILITY_CONFLICT" });
  });

  it("lets a free day through", async () => {
    const { db } = fakeDb([]);
    await expect(
      assertFoxerNotBlocked(db, "u1", day("2027-06-12"), day("2027-06-12")),
    ).resolves.toBeUndefined();
  });
});

describe("findFoxerBookedDays", () => {
  it("joins a Provider's bookings and the events an Event Foxer runs", async () => {
    const eventFindMany = vi.fn(async () => [
      {
        startAt: d("2027-06-20T10:00:00+08:00"),
        endAt: d("2027-06-21T02:00:00+08:00"),
      },
    ]);
    const db = {
      eventServiceTransaction: { findMany: vi.fn(async () => []) },
      serviceBooking: {
        findMany: vi.fn(async () => [
          {
            scheduledDate: d("2027-06-05T09:00:00+08:00"),
            endDate: null,
            location: "Makati",
            sessions: [],
          },
          // api#857: two sessions close their own days, not the day between.
          {
            scheduledDate: d("2027-06-08T18:00:00+08:00"),
            endDate: d("2027-06-10T22:00:00+08:00"),
            location: "Makati",
            sessions: [
              {
                startAt: d("2027-06-08T18:00:00+08:00"),
                endAt: d("2027-06-08T22:00:00+08:00"),
              },
              {
                startAt: d("2027-06-10T18:00:00+08:00"),
                endAt: d("2027-06-10T22:00:00+08:00"),
              },
            ],
          },
        ]),
      },
      event: { findMany: eventFindMany },
    } as never;

    const days = await findFoxerBookedDays(db, "u1", {
      start: day("2027-06-01"),
      end: day("2027-07-01"),
    });

    expect(days).toEqual([
      "2027-06-05",
      "2027-06-08",
      "2027-06-10",
      "2027-06-20",
      "2027-06-21",
    ]);
    // Events a client has paid for, or is paying for inside the 24-hour
    // hold, close the Event Foxer's day.
    expect(eventFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          organizerId: "u1",
          bookings: {
            some: {
              OR: [
                { status: { in: ["confirmed", "active"] } },
                { status: "pending", expiresAt: { gt: expect.any(Date) } },
              ],
            },
          },
        }),
      }),
    );
  });
});

describe("AvailabilitySvc.reserve on a service", () => {
  const txWith = (blocked: unknown[]) =>
    ({
      $executeRaw: vi.fn(async () => 1),
      eventServiceTransaction: {
        findFirst: vi.fn(async () => null),
        findMany: vi.fn(async () => []),
      },
      serviceBooking: {
        findFirst: vi.fn(async () => null),
        findMany: vi.fn(async () => []),
      },
      service: { findUnique: vi.fn(async () => ({ ownerId: "p1" })) },
      foxerUnavailability: { findMany: vi.fn(async () => blocked) },
    }) as never;

  const item = {
    kind: "service" as const,
    itemId: "s1",
    dateRange: {
      start: d("2027-06-12T10:00:00+08:00"),
      end: d("2027-06-12T18:00:00+08:00"),
    },
    location: "Makati",
  };

  it("refuses a day the provider blocked, every booking path included", async () => {
    const { default: AvailabilitySvc } =
      await import("../src/modules/availability/availability.service");
    await expect(
      AvailabilitySvc.reserve(txWith([{ id: "r1" }]), [item]),
    ).rejects.toMatchObject({ status: 409, code: "AVAILABILITY_CONFLICT" });
  });

  it("books a free day", async () => {
    const { default: AvailabilitySvc } =
      await import("../src/modules/availability/availability.service");
    await expect(
      AvailabilitySvc.reserve(txWith([]), [item]),
    ).resolves.toBeUndefined();
  });
});
