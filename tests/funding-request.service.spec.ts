import { describe, it, expect, vi, beforeEach } from "vitest";
import { FundingNeed } from "@prisma/client";

/**
 * api#537 phase 4: an Event Foxer asks every Investor for funds or services
 * for one of their own upcoming Events.
 */

const repo = vi.hoisted(() => ({
  findEvent: vi.fn(),
  create: vi.fn(async (d: unknown) => ({ id: "fr1", ...(d as object) })),
  findById: vi.fn(),
  findOpen: vi.fn(),
  findByRequester: vi.fn(),
  closeIfOpen: vi.fn(async () => 1),
  markAnswered: vi.fn(),
}));
vi.mock("../src/modules/funding-request/funding-request.repository", () => ({
  default: repo,
}));
vi.mock("../src/utils/prisma", () => ({ prisma: {} }));

import FundingRequestSvc from "../src/modules/funding-request/funding-request.service";

const future = new Date(Date.now() + 7 * 864e5);
const base = {
  eventId: "e1",
  purpose: "Cover the venue's price for the gala",
  needs: FundingNeed.funds,
  amountNeeded: 20000,
};

beforeEach(() => {
  Object.values(repo).forEach((f) => f.mockClear());
  repo.findEvent.mockResolvedValue({
    id: "e1",
    organizerId: "foxer",
    startAt: future,
    name: "Gala",
  });
});

describe("FundingRequestSvc.create", () => {
  it("creates a request for the Event Foxer's own upcoming Event", async () => {
    const r = await FundingRequestSvc.create("foxer", base);
    expect(r).toMatchObject({ requesterId: "foxer", amountNeeded: 20000 });
  });

  it("refuses someone else's Event", async () => {
    await expect(FundingRequestSvc.create("other", base)).rejects.toMatchObject(
      {
        status: 403,
      },
    );
    expect(repo.create).not.toHaveBeenCalled();
  });

  it("refuses an Event that has started", async () => {
    repo.findEvent.mockResolvedValue({
      id: "e1",
      organizerId: "foxer",
      startAt: new Date(Date.now() - 1000),
    });
    await expect(FundingRequestSvc.create("foxer", base)).rejects.toThrow(
      /already started/,
    );
  });

  it("needs an amount when asking for funds", async () => {
    await expect(
      FundingRequestSvc.create("foxer", { ...base, amountNeeded: undefined }),
    ).rejects.toThrow(/how much/);
  });

  it("needs a service when asking for services, and keeps no amount", async () => {
    await expect(
      FundingRequestSvc.create("foxer", {
        ...base,
        needs: FundingNeed.services,
        servicesNeeded: [" ", ""],
      }),
    ).rejects.toThrow(/at least one service/);

    const r = await FundingRequestSvc.create("foxer", {
      ...base,
      needs: FundingNeed.services,
      servicesNeeded: ["catering", "catering", "lights"],
    });
    expect(r).toMatchObject({
      amountNeeded: undefined,
      servicesNeeded: ["catering", "lights"],
    });
  });
});

describe("FundingRequestSvc.get and close", () => {
  const request = { id: "fr1", requesterId: "foxer", status: "open" };
  const viewer = (userId: string, roleType: string[]) =>
    ({ userId, email: "x", systemRole: "user", roleType }) as never;

  it("shows a request to its Event Foxer and to Investors, not to others", async () => {
    repo.findById.mockResolvedValue(request);
    await expect(
      FundingRequestSvc.get("fr1", viewer("foxer", ["eventFoxer"])),
    ).resolves.toBe(request);
    await expect(
      FundingRequestSvc.get(
        "fr1",
        viewer("inv", ["investor", "providerFoxer"]),
      ),
    ).resolves.toBe(request);
    await expect(
      FundingRequestSvc.get("fr1", viewer("citizen", [])),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("lets only the Event Foxer close it, once", async () => {
    repo.findById.mockResolvedValue(request);
    await expect(FundingRequestSvc.close("fr1", "inv")).rejects.toMatchObject({
      status: 403,
    });
    await FundingRequestSvc.close("fr1", "foxer");
    expect(repo.closeIfOpen).toHaveBeenCalledWith("fr1", expect.any(Date));

    repo.findById.mockResolvedValue({ ...request, status: "closed" });
    await expect(FundingRequestSvc.close("fr1", "foxer")).rejects.toMatchObject(
      {
        status: 409,
      },
    );
  });
});
