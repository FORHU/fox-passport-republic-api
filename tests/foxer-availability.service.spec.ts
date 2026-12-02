import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * A Provider or Event Foxer blocking days for themselves, and the public
 * calendar a client books against (FoxerAvailabilitySvc).
 */

const repo = vi.hoisted(() => ({
  listForUser: vi.fn(),
  findTouching: vi.fn(),
  lockUser: vi.fn(async () => {}),
  replace: vi.fn(),
  deleteOwn: vi.fn(),
  userExists: vi.fn(),
}));
const helpers = vi.hoisted(() => ({
  findFoxerBookedDays: vi.fn(),
  findBlockedRanges: vi.fn(),
}));
const invalidateAll = vi.hoisted(() => vi.fn(async () => {}));
const announceToUser = vi.hoisted(() => vi.fn());

vi.mock(
  "../src/modules/foxer-availability/foxer-availability.repository",
  () => ({ default: repo }),
);
vi.mock("../src/modules/availability/foxer-unavailability", async (orig) => ({
  ...(await orig<object>()),
  ...helpers,
}));
vi.mock("../src/utils/prisma", () => ({
  connectToPrisma: vi.fn(async () => {}),
  prisma: { $transaction: (fn: (tx: unknown) => unknown) => fn({}) },
}));
vi.mock("../src/utils/cache-namespaces", () => ({
  bookingCache: { invalidateAll },
}));
vi.mock("../src/infrastructure/socket/invalidate", () => ({ announceToUser }));

import FoxerAvailabilitySvc from "../src/modules/foxer-availability/foxer-availability.service";

const day = (key: string) => new Date(`${key}T00:00:00.000Z`);

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2027-06-01T08:00:00Z"));
  helpers.findFoxerBookedDays.mockResolvedValue([]);
  helpers.findBlockedRanges.mockResolvedValue([]);
  repo.findTouching.mockResolvedValue([]);
  repo.replace.mockImplementation(async (_u, _ids, r) => ({
    id: "new",
    ...r,
  }));
});
afterEach(() => vi.useRealTimers());

describe("block", () => {
  it("saves a range and tells the Foxer's screens and the package calendars", async () => {
    const saved = await FoxerAvailabilitySvc.block("u1", {
      startDate: "2027-06-10",
      endDate: "2027-06-16",
      reason: " Holiday ",
    });
    expect(saved).toEqual({
      id: "new",
      startDate: "2027-06-10",
      endDate: "2027-06-16",
      reason: "Holiday",
    });
    expect(repo.lockUser).toHaveBeenCalledWith("u1", expect.anything());
    expect(invalidateAll).toHaveBeenCalled();
    expect(announceToUser).toHaveBeenCalledWith("u1", "bookings");
  });

  it("refuses a range over a day the Foxer is booked", async () => {
    helpers.findFoxerBookedDays.mockResolvedValue(["2027-06-12"]);
    await expect(
      FoxerAvailabilitySvc.block("u1", {
        startDate: "2027-06-10",
        endDate: "2027-06-16",
      }),
    ).rejects.toMatchObject({ status: 409, code: "BOOKED_DAY" });
    expect(repo.replace).not.toHaveBeenCalled();
  });

  it("merges ranges it overlaps or touches into one", async () => {
    repo.findTouching.mockResolvedValue([
      {
        id: "a",
        startDate: day("2027-06-05"),
        endDate: day("2027-06-09"),
        reason: null,
      },
      {
        id: "b",
        startDate: day("2027-06-15"),
        endDate: day("2027-06-20"),
        reason: "Trip",
      },
    ]);
    const saved = await FoxerAvailabilitySvc.block("u1", {
      startDate: "2027-06-10",
      endDate: "2027-06-16",
    });
    expect(repo.replace).toHaveBeenCalledWith(
      "u1",
      ["a", "b"],
      {
        startDate: day("2027-06-05"),
        endDate: day("2027-06-20"),
        reason: "Trip",
      },
      expect.anything(),
    );
    expect(saved).toMatchObject({
      startDate: "2027-06-05",
      endDate: "2027-06-20",
    });
  });

  it.each([
    ["an end before the start", "2027-06-10", "2027-06-09"],
    ["days already past", "2027-05-20", "2027-05-25"],
    ["more than a year", "2027-06-10", "2028-06-11"],
  ])("refuses %s", async (_why, startDate, endDate) => {
    await expect(
      FoxerAvailabilitySvc.block("u1", { startDate, endDate }),
    ).rejects.toMatchObject({ status: 400 });
  });
});

describe("unblock", () => {
  it("answers not found for a range that isn't the caller's", async () => {
    repo.deleteOwn.mockResolvedValue({ count: 0 });
    await expect(FoxerAvailabilitySvc.unblock("u1", "x")).rejects.toMatchObject(
      {
        status: 404,
      },
    );
  });

  it("removes the caller's range", async () => {
    repo.deleteOwn.mockResolvedValue({ count: 1 });
    await FoxerAvailabilitySvc.unblock("u1", "r1");
    expect(repo.deleteOwn).toHaveBeenCalledWith("u1", "r1");
    expect(invalidateAll).toHaveBeenCalled();
  });
});

describe("unavailableDates", () => {
  it("merges booked and blocked days without saying which", async () => {
    repo.userExists.mockResolvedValue({ id: "f1" });
    helpers.findFoxerBookedDays.mockResolvedValue(["2027-06-05", "2027-06-12"]);
    helpers.findBlockedRanges.mockResolvedValue([
      { startDate: day("2027-06-12"), endDate: day("2027-06-13") },
    ]);
    const { dates } = await FoxerAvailabilitySvc.unavailableDates(
      "f1",
      "2027-06-01",
      "2027-06-30",
    );
    expect(dates).toEqual(["2027-06-05", "2027-06-12", "2027-06-13"]);
  });

  it("never answers for days already past", async () => {
    repo.userExists.mockResolvedValue({ id: "f1" });
    helpers.findFoxerBookedDays.mockResolvedValue(["2027-05-20", "2027-06-02"]);
    const { dates } = await FoxerAvailabilitySvc.unavailableDates(
      "f1",
      "2027-05-01",
      "2027-06-30",
    );
    expect(dates).toEqual(["2027-06-02"]);
  });

  it("answers not found for someone who doesn't exist", async () => {
    repo.userExists.mockResolvedValue(null);
    await expect(
      FoxerAvailabilitySvc.unavailableDates("nobody"),
    ).rejects.toMatchObject({ status: 404 });
  });
});
