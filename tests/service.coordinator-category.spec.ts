import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * api#608: offering Event coordinators as a service needs an approved Event
 * Coordinator application with a background clearance. The category is
 * operational authority, not a marketing tag. Taking an existing listing off
 * the market is always allowed, so none gets stuck live.
 */

const repo = vi.hoisted(() => ({
  createService: vi.fn(async (data: Record<string, unknown>) => data),
  getServiceById: vi.fn(),
  updateService: vi.fn(async (id: string, data: Record<string, unknown>) => ({
    id,
    ...data,
  })),
  findOwnerCoordinator: vi.fn(),
}));

vi.mock("../src/modules/service/service.repository", () => ({
  default: repo,
}));
vi.mock("../src/modules/event-transaction/event-conflict.service", () => ({
  default: { notifyListingGone: vi.fn(async () => undefined) },
}));

import ServiceSvc from "../src/modules/service/service.service";

const coordinator = (id: string, approved: boolean) => ({
  id,
  roleType: ["providerFoxer"],
  foxerSpecializations: [
    { roleType: "providerFoxer", category: "event_coordinators" },
  ],
  roleRequests: approved
    ? [
        {
          status: "approved",
          roleType: "eventCoordinator",
          organizerApplication: {
            backgroundClearanceFile: { uploadedBy: id, deletedAt: null },
          },
          providerFoxerApplication: null,
        },
      ]
    : [],
});

const draft = (category: string) => ({
  ownerId: "p1",
  category: category as never,
  name: "Wedding coordination",
  city: "Davao",
  country: "PH",
  price: 1000,
  status: "draft" as never,
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe("creating an Event coordinators service", () => {
  it("is refused for a Provider who isn't an approved Coordinator (403)", async () => {
    repo.findOwnerCoordinator.mockResolvedValue(coordinator("p1", false));
    await expect(
      ServiceSvc.createService(draft("event_coordinators")),
    ).rejects.toMatchObject({ status: 403 });
    expect(repo.createService).not.toHaveBeenCalled();
  });

  it("is allowed for an approved Coordinator", async () => {
    repo.findOwnerCoordinator.mockResolvedValue(coordinator("p1", true));
    await ServiceSvc.createService(draft("event_coordinators"));
    expect(repo.createService).toHaveBeenCalled();
  });

  it("doesn't check anything extra for other categories", async () => {
    await ServiceSvc.createService(draft("photography"));
    expect(repo.findOwnerCoordinator).not.toHaveBeenCalled();
    expect(repo.createService).toHaveBeenCalled();
  });
});

describe("editing into or within Event coordinators", () => {
  const existing = (category: string) => ({
    id: "s1",
    ownerId: "p1",
    category,
    status: "available",
    description: "x",
    images: [{ id: "i1" }],
    deletedAt: null,
  });

  it("refuses moving a listing into the category without approval", async () => {
    repo.getServiceById.mockResolvedValue(existing("photography"));
    repo.findOwnerCoordinator.mockResolvedValue(coordinator("p1", false));
    await expect(
      ServiceSvc.updateService("s1", "p1", {
        category: "event_coordinators" as never,
      }),
    ).rejects.toMatchObject({ status: 403 });
    expect(repo.updateService).not.toHaveBeenCalled();
  });

  it("refuses editing an existing coordinator listing without approval", async () => {
    repo.getServiceById.mockResolvedValue(existing("event_coordinators"));
    repo.findOwnerCoordinator.mockResolvedValue(coordinator("p1", false));
    await expect(
      ServiceSvc.updateService("s1", "p1", { price: 2000 }),
    ).rejects.toMatchObject({ status: 403 });
    expect(repo.updateService).not.toHaveBeenCalled();
  });

  // The moves an owner can make from a live listing (service-status.ts).
  it.each(["paused", "archived"])(
    "always lets the owner take an existing coordinator listing off the market (%s)",
    async (status) => {
      repo.getServiceById.mockResolvedValue(existing("event_coordinators"));
      repo.findOwnerCoordinator.mockResolvedValue(coordinator("p1", false));
      await ServiceSvc.updateService("s1", "p1", { status: status as never });
      expect(repo.updateService).toHaveBeenCalled();
    },
  );
});
