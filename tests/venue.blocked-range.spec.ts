import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * A Mayor blocks a whole range of days at once (a week off, a renovation),
 * not only one day per call.
 */

const svc = vi.hoisted(() => ({
  addBlockedDates: vi.fn(async () => ({ id: "v1", blockedDates: [] })),
  removeBlockedDates: vi.fn(async () => ({ id: "v1", blockedDates: [] })),
}));
vi.mock("../src/modules/venue/venue.service", () => ({ default: svc }));
vi.mock("../src/utils/prisma", () => ({
  connectToPrisma: vi.fn(async () => {}),
  prisma: {},
}));

import VenueCtrl from "../src/modules/venue/venue.controller";

const day = (key: string) => new Date(`${key}T00:00:00.000Z`);

function fakeRes() {
  return {
    statusCode: 0,
    payload: undefined as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(p: unknown) {
      this.payload = p;
      return this;
    },
  };
}
const user = { userId: "mayor" };

beforeEach(() => vi.clearAllMocks());

describe("POST /venues/:id/blocked-dates", () => {
  it("still blocks a single day", async () => {
    const res = fakeRes();
    await VenueCtrl.blockDate(
      {
        params: { id: "v1" },
        body: { date: "2027-06-12T15:30:00Z" },
        user,
      } as never,
      res as never,
    );
    expect(res.statusCode).toBe(200);
    expect(svc.addBlockedDates).toHaveBeenCalledWith({
      venueId: "v1",
      requesterId: "mayor",
      dates: [day("2027-06-12")],
    });
  });

  it("blocks every day of a range, both ends included", async () => {
    const res = fakeRes();
    await VenueCtrl.blockDate(
      {
        params: { id: "v1" },
        body: { startDate: "2027-06-12", endDate: "2027-06-14" },
        user,
      } as never,
      res as never,
    );
    expect(res.statusCode).toBe(200);
    expect(svc.addBlockedDates).toHaveBeenCalledWith(
      expect.objectContaining({
        dates: [day("2027-06-12"), day("2027-06-13"), day("2027-06-14")],
      }),
    );
  });

  it("refuses a range longer than a year", async () => {
    const res = fakeRes();
    await VenueCtrl.blockDate(
      {
        params: { id: "v1" },
        body: { startDate: "2027-01-01", endDate: "2028-06-01" },
        user,
      } as never,
      res as never,
    );
    expect(res.statusCode).toBe(400);
    expect(svc.addBlockedDates).not.toHaveBeenCalled();
  });

  it("refuses an end before the start", async () => {
    const res = fakeRes();
    await VenueCtrl.blockDate(
      {
        params: { id: "v1" },
        body: { startDate: "2027-06-14", endDate: "2027-06-12" },
        user,
      } as never,
      res as never,
    );
    expect(res.statusCode).toBe(400);
  });
});

describe("DELETE /venues/:id/blocked-dates?start=&end=", () => {
  it("unblocks every day of the range", async () => {
    const res = fakeRes();
    await VenueCtrl.unblockRange(
      {
        params: { id: "v1" },
        query: { start: "2027-06-12", end: "2027-06-13" },
        user,
      } as never,
      res as never,
    );
    expect(res.statusCode).toBe(200);
    expect(svc.removeBlockedDates).toHaveBeenCalledWith({
      venueId: "v1",
      requesterId: "mayor",
      dates: [day("2027-06-12"), day("2027-06-13")],
    });
  });
});
