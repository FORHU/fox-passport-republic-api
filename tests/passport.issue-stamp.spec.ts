import { beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";

/**
 * When a completed booking earns a passport stamp (api#522): only a verified
 * check-in, never an admin's review, a refunded booking or a second booking
 * on an event already stamped. The attendance reward runs either way, as
 * before.
 */

const repo = vi.hoisted(() => ({
  findBookingForStamp: vi.fn(),
  upsertPassport: vi.fn(async () => ({ id: "p1" })),
  findStampByBooking: vi.fn(async () => null),
  findStampForEvent: vi.fn(async () => null),
  findCheckedInGuests: vi.fn(async () => []),
  findApprovedVenueForBooking: vi.fn(),
  findVenueForEvent: vi.fn(async () => null),
  findDistinctStampVenues: vi.fn(async () => []),
  createStamp: vi.fn(async () => ({})),
}));
vi.mock("../src/modules/passport/passport.repository", () => ({
  default: repo,
}));

const rewards = vi.hoisted(() => ({ grant: vi.fn(async () => ({})) }));
vi.mock("../src/modules/reward/reward.service", () => ({ default: rewards }));
vi.mock("../src/modules/milestone/milestone.service", () => ({
  default: { reconcile: vi.fn(async () => []) },
}));

const notices = vi.hoisted(() => ({ create: vi.fn(async () => ({})) }));
vi.mock("../src/modules/notifications/user-notification.service", () => ({
  default: notices,
}));
vi.mock("../src/modules/seed/seed.repository", () => ({
  default: { isRealActivity: vi.fn(async () => true) },
}));

import PassportSvc from "../src/modules/passport/passport.service";

const BOOKING = {
  id: "b1",
  userId: "u1",
  eventId: "e1",
  status: "completed",
  checkedIn: true,
  startAt: new Date("2026-11-20T10:00:00Z"),
  event: {
    id: "e1",
    name: "Garden night",
    targetCity: "Manila",
    targetCountry: "Philippines",
    platformFeeAmount: 0,
    place: null as null | object,
  },
  _count: { refunds: 0 },
};

const VENUE = {
  venueId: "v1",
  venue: { id: "v1", name: "Hall", city: "Manila", stampIconUrl: null },
};

beforeEach(() => {
  vi.clearAllMocks();
  repo.findBookingForStamp.mockResolvedValue(structuredClone(BOOKING));
  repo.findApprovedVenueForBooking.mockResolvedValue(VENUE);
});

describe("PassportSvc.issueStamp", () => {
  it("stamps a checked-in booking at its venue, and rewards attendance", async () => {
    await PassportSvc.issueStamp("b1");
    expect(repo.createStamp).toHaveBeenCalledWith(
      expect.objectContaining({
        passportId: "p1",
        bookingId: "b1",
        eventId: "e1",
        venueId: "v1",
        locationType: "venue",
        locationName: "Hall",
        locationCity: "Manila",
        location: "Manila, Philippines",
      }),
    );
    // Attending earns XP but no Tokens (api#606).
    expect(rewards.grant).toHaveBeenCalledWith(
      expect.objectContaining({ action: "attend_event", coinsOverride: 0 }),
    );
  });

  it("stamps at the event's Place when there is no venue", async () => {
    repo.findApprovedVenueForBooking.mockResolvedValue(null);
    repo.findBookingForStamp.mockResolvedValue({
      ...structuredClone(BOOKING),
      event: {
        ...BOOKING.event,
        place: {
          id: "pl1",
          name: "Garden",
          city: "Cebu City",
          country: "Philippines",
        },
      },
    });
    await PassportSvc.issueStamp("b1");
    const data = repo.createStamp.mock.calls[0][0];
    expect(data).toMatchObject({
      placeId: "pl1",
      locationType: "place",
      locationName: "Garden",
      locationCity: "Cebu City",
    });
    expect(data).not.toHaveProperty("venueId");
  });

  it.each([
    ["an admin's review", { byReview: true }, {}],
    ["no check-in", {}, { checkedIn: false }],
    ["a disputed booking", {}, { status: "disputed" }],
    ["a refunded booking", {}, { _count: { refunds: 1 } }],
  ])("doesn't stamp after %s, but still rewards", async (_, opts, over) => {
    repo.findBookingForStamp.mockResolvedValue({
      ...structuredClone(BOOKING),
      ...over,
    });
    await PassportSvc.issueStamp("b1", opts);
    expect(repo.createStamp).not.toHaveBeenCalled();
    expect(rewards.grant).toHaveBeenCalled();
  });

  it("doesn't stamp an event this Citizen already has", async () => {
    repo.findStampForEvent.mockResolvedValue({ id: "s0" } as never);
    await PassportSvc.issueStamp("b1");
    expect(repo.createStamp).not.toHaveBeenCalled();
  });

  it("does nothing again for a booking already stamped", async () => {
    repo.findStampByBooking.mockResolvedValue({ id: "s1" } as never);
    await PassportSvc.issueStamp("b1");
    expect(repo.createStamp).not.toHaveBeenCalled();
    expect(rewards.grant).not.toHaveBeenCalled();
  });

  it("treats a lost race on the unique key as already stamped", async () => {
    repo.createStamp.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError("dup", {
        code: "P2002",
        clientVersion: "test",
      }),
    );
    await expect(PassportSvc.issueStamp("b1")).resolves.toBeUndefined();
  });

  it("gives no stamp with neither a Venue nor a Place", async () => {
    repo.findApprovedVenueForBooking.mockResolvedValue(null);
    await PassportSvc.issueStamp("b1");
    expect(repo.createStamp).not.toHaveBeenCalled();
  });
});

describe("the notice a guest gets for their stamp (api#572)", () => {
  const twoGuests = [
    { id: "a1", userId: "g1" },
    { id: "a2", userId: "g2" },
  ];
  beforeEach(() => {
    repo.createStamp.mockResolvedValue({});
    repo.findStampForEvent.mockResolvedValue(null);
    repo.findCheckedInGuests.mockResolvedValue(twoGuests as never);
  });

  it("tells each guest, and links to their passport", async () => {
    await PassportSvc.stampGuests("b1");
    expect(notices.create).toHaveBeenCalledTimes(2);
    expect(notices.create).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "g1",
        type: "PASSPORT_STAMP_EARNED",
        message: "Your stamp for Garden night is in your passport.",
        metadata: { bookingId: "b1", eventId: "e1", link: "/user/passport" },
      }),
    );
  });

  it("says nothing when the guest already has the event's stamp", async () => {
    repo.findStampForEvent.mockResolvedValue({ id: "s0" } as never);
    await PassportSvc.stampGuests("b1");
    expect(notices.create).not.toHaveBeenCalled();
  });

  it("says nothing when another check-in wrote the stamp first", async () => {
    repo.createStamp.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError("dup", {
        code: "P2002",
        clientVersion: "test",
      }),
    );
    await PassportSvc.stampGuests("b1");
    expect(notices.create).not.toHaveBeenCalled();
  });

  it("says nothing when no stamp could be written", async () => {
    repo.findApprovedVenueForBooking.mockResolvedValue(null);
    await PassportSvc.stampGuests("b1");
    expect(notices.create).not.toHaveBeenCalled();
  });

  it("still stamps the next guest when a notice fails", async () => {
    notices.create.mockRejectedValueOnce(new Error("down"));
    await PassportSvc.stampGuests("b1");
    expect(repo.createStamp).toHaveBeenCalledTimes(2);
    expect(notices.create).toHaveBeenCalledTimes(2);
  });

  it("doesn't notify anyone after an admin's review", async () => {
    await PassportSvc.issueStamp("b1", { byReview: true });
    expect(notices.create).not.toHaveBeenCalled();
  });
});
