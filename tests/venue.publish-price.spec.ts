import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Request, Response } from "express";
import { PUBLISH_NEEDS_PRICE } from "../src/utils/listing-images";

/**
 * api#662: A Venue is a rented location, so publishing one (`pending` or
 * `available`) requires a price greater than 0 (`PUBLISH_NEEDS_PRICE`), just
 * like Gear and Services (api#648). Drafts may be saved unpriced (`price: 0`),
 * and archiving or rejecting a ₱0 venue continues to work.
 */

vi.mock("../src/utils/redis.util", () => ({
  default: { getClient: () => null },
}));
vi.mock("../src/infrastructure/socket/invalidate", () => ({
  announceAdminQueueChanged: vi.fn(),
  announceToAdmins: vi.fn(),
  announceToUser: vi.fn(),
}));

const repo = vi.hoisted(() => ({
  createVenue: vi.fn(async (d: Record<string, unknown>) => ({
    id: "v1",
    ...d,
  })),
  updateVenue: vi.fn(async (id: string, d: Record<string, unknown>) => ({
    id,
    ...d,
  })),
  archiveVenue: vi.fn(async (id: string) => ({ id, status: "archived" })),
  findVenueById: vi.fn(),
  findLiveVenuesWithBoundary: vi.fn(async () => []),
}));
vi.mock("../src/modules/venue/venue.repository", () => ({ default: repo }));

const adminRepo = vi.hoisted(() => ({
  setVenueStatus: vi.fn(async (id: string, status: string) => ({
    id,
    mayorId: "m1",
    status,
  })),
}));
vi.mock("stripe", () => ({
  default: class MockStripe {},
}));
vi.mock("../src/modules/admin/admin.repository", () => ({
  default: adminRepo,
}));

const { default: VenueSvc } =
  await import("../src/modules/venue/venue.service");
const { default: VenueCtrl } =
  await import("../src/modules/venue/venue.controller");
const { default: AdminSvc } =
  await import("../src/modules/admin/admin.service");

type Result = { statusCode: number; body: Record<string, unknown> };

function call(
  handler: (req: Request, res: Response) => Promise<unknown>,
  body: Record<string, unknown>,
  params: Record<string, string> = {},
): Promise<Result> {
  const res = {
    statusCode: 0,
    body: undefined as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
  };
  const req = {
    user: { userId: "m1", systemRole: "user" },
    body,
    params,
  } as unknown as Request;
  return handler(req, res as unknown as Response).then(() => res as Result);
}

const publishFields = {
  name: "Pine Hall",
  description: "A hall among the pines",
  category: "outdoor",
  capacity: 50,
  address: "12 Session Road",
  country: "Philippines",
  state: "Benguet",
  city: "City of Baguio",
  district: "Ambiong",
  imgIds: ["img-1"],
};

const storedDraft = {
  id: "v1",
  mayorId: "m1",
  status: "draft",
  ...publishFields,
  price: 0,
  boundary: null,
  images: [{ id: "img-1" }],
};

describe("Venue publish price enforcement (api#662)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("creating a venue", () => {
    it("refuses publishing a new venue with no price", async () => {
      const { statusCode, body } = await call(
        VenueCtrl.createVenue,
        publishFields,
      );

      expect(statusCode).toBe(400);
      expect(body.message).toBe(PUBLISH_NEEDS_PRICE);
      expect(repo.createVenue).not.toHaveBeenCalled();
    });

    it("refuses publishing a new venue at ₱0", async () => {
      const { statusCode, body } = await call(VenueCtrl.createVenue, {
        ...publishFields,
        price: 0,
      });

      expect(statusCode).toBe(400);
      expect(body.message).toBe(PUBLISH_NEEDS_PRICE);
      expect(repo.createVenue).not.toHaveBeenCalled();
    });

    it("saves a ₱0 or unpriced draft", async () => {
      const zeroDraft = await call(VenueCtrl.createVenue, {
        name: "Pine Hall",
        status: "draft",
        price: 0,
      });
      expect(zeroDraft.statusCode).toBe(201);
      expect(repo.createVenue).toHaveBeenCalledWith(
        expect.objectContaining({ status: "draft", price: 0 }),
      );

      const unpricedDraft = await call(VenueCtrl.createVenue, {
        name: "Pine Hall",
        status: "draft",
      });
      expect(unpricedDraft.statusCode).toBe(201);
    });

    it("publishes a complete venue with a positive price", async () => {
      const { statusCode } = await call(VenueCtrl.createVenue, {
        ...publishFields,
        price: 3500,
      });

      expect(statusCode).toBe(201);
      expect(repo.createVenue).toHaveBeenCalledWith(
        expect.objectContaining({ status: "pending", price: 3500 }),
      );
    });
  });

  describe("submitting a draft or updating a live venue", () => {
    it("refuses submitting a ₱0 draft without adding a positive price", async () => {
      repo.findVenueById.mockResolvedValue(storedDraft);

      const { statusCode, body } = await call(
        VenueCtrl.updateVenue,
        { status: "pending" },
        { id: "v1" },
      );

      expect(statusCode).toBe(400);
      expect(body.message).toBe(PUBLISH_NEEDS_PRICE);
      expect(repo.updateVenue).not.toHaveBeenCalled();
    });

    it("submits a draft once a positive price is supplied", async () => {
      repo.findVenueById.mockResolvedValue(storedDraft);

      const { statusCode } = await call(
        VenueCtrl.updateVenue,
        { status: "pending", price: 4500 },
        { id: "v1" },
      );

      expect(statusCode).toBe(200);
      expect(repo.updateVenue).toHaveBeenCalledWith(
        "v1",
        expect.objectContaining({ status: "pending", price: 4500 }),
      );
    });

    it.each(["pending", "available"] as const)(
      "refuses updating a %s venue to ₱0",
      async (liveStatus) => {
        repo.findVenueById.mockResolvedValue({
          ...storedDraft,
          status: liveStatus,
          price: 4500,
        });

        const { statusCode, body } = await call(
          VenueCtrl.updateVenue,
          { price: 0 },
          { id: "v1" },
        );

        expect(statusCode).toBe(400);
        expect(body.message).toBe(PUBLISH_NEEDS_PRICE);
        expect(repo.updateVenue).not.toHaveBeenCalled();
      },
    );

    it("refuses moving an archived or rejected ₱0 venue back to pending without a price", async () => {
      for (const offStatus of ["archived", "rejected"] as const) {
        repo.findVenueById.mockResolvedValue({
          ...storedDraft,
          status: offStatus,
          price: 0,
        });

        const { statusCode, body } = await call(
          VenueCtrl.updateVenue,
          { status: "pending" },
          { id: "v1" },
        );

        expect(statusCode).toBe(400);
        expect(body.message).toBe(PUBLISH_NEEDS_PRICE);
      }
      expect(repo.updateVenue).not.toHaveBeenCalled();
    });
  });

  describe("archiving and rejecting a ₱0 venue", () => {
    it("allows archiving a ₱0 venue via deleteVenue", async () => {
      repo.findVenueById.mockResolvedValue({
        ...storedDraft,
        status: "pending",
        price: 0,
      });

      const { statusCode } = await call(
        VenueCtrl.deleteVenue,
        {},
        { id: "v1" },
      );

      expect(statusCode).toBe(200);
      expect(repo.archiveVenue).toHaveBeenCalledWith("v1");
    });

    it("allows admin rejection of a ₱0 venue", async () => {
      vi.spyOn(AdminSvc as never, "settled" as never).mockResolvedValue(
        undefined as never,
      );

      const rejected = await AdminSvc.rejectVenue("v1", "Missing pricing");

      expect(rejected).toEqual(
        expect.objectContaining({ id: "v1", status: "archived" }),
      );
      expect(adminRepo.setVenueStatus).toHaveBeenCalledWith(
        "v1",
        "archived",
        "Missing pricing",
      );
    });

    it("allows off-market updates on an archived or rejected ₱0 venue", async () => {
      for (const offStatus of ["archived", "rejected"] as const) {
        repo.findVenueById.mockResolvedValue({
          ...storedDraft,
          status: offStatus,
          price: 0,
        });

        const res = await VenueSvc.updateVenue({
          id: "v1",
          requesterId: "m1",
          data: { price: 0 },
        });
        expect(res).toBeDefined();
      }
      expect(repo.updateVenue).toHaveBeenCalledTimes(2);
    });
  });
});
