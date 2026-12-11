import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Request, Response } from "express";

/**
 * api#496: a venue builder item is Included (no price) or an add-on, never
 * both, on create and on update. The repository is stubbed; the controller
 * and service are real.
 */

vi.mock("../src/utils/redis.util", () => ({
  default: { getClient: () => null },
}));
vi.mock("../src/infrastructure/socket/invalidate", () => ({
  announceAdminQueueChanged: vi.fn(),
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
  findVenueById: vi.fn(),
  findLiveVenuesWithBoundary: vi.fn(async () => []),
}));
vi.mock("../src/modules/venue/venue.repository", () => ({ default: repo }));

const { default: VenueCtrl } =
  await import("../src/modules/venue/venue.controller");

type Result = { statusCode: number; body: any };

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

// A draft the owner already has.
const saved = {
  id: "v1",
  mayorId: "m1",
  status: "draft",
  name: "Pine Hall",
  description: "",
  category: "",
  capacity: 0,
  address: "",
  city: "",
  country: "",
  state: null,
  district: null,
  boundary: null,
  coverageArea: null,
  images: [],
};
beforeEach(() => vi.clearAllMocks());

const projector = { id: "tech-projector", name: "Projector", value: 1200 };
const hours = (includedItems: unknown[], addonItems: unknown[] = []) => ({
  operatingHours: { studioResources: { includedItems, addonItems } },
});

describe("Included items and add-ons (api#496)", () => {
  it("creates a venue whose Included items have no price", async () => {
    const { statusCode } = await call(VenueCtrl.createVenue, {
      name: "Pine Hall",
      status: "draft",
      ...hours(
        [{ ...projector, value: 0 }],
        [{ id: "s", name: "Staff", value: 500 }],
      ),
    });

    expect(statusCode).toBe(201);
    expect(repo.createVenue).toHaveBeenCalledTimes(1);
  });

  it("refuses a price on an Included item, and names it", async () => {
    const { statusCode, body } = await call(VenueCtrl.createVenue, {
      name: "Pine Hall",
      status: "draft",
      ...hours([projector]),
    });

    expect(statusCode).toBe(400);
    expect(body.message).toBe(
      "Included item Projector can't have a price. Set it to 0, or move it to the add-ons to charge for it.",
    );
    expect(repo.createVenue).not.toHaveBeenCalled();
  });

  it("refuses an item that is both Included and an add-on, by id or by name", async () => {
    for (const addon of [
      projector,
      { id: "custom-9", name: " projector ", value: 900 },
    ]) {
      const { statusCode, body } = await call(VenueCtrl.createVenue, {
        name: "Pine Hall",
        status: "draft",
        ...hours([{ ...projector, value: 0 }], [addon]),
      });

      expect(statusCode).toBe(400);
      expect(body.message).toContain("is both Included and an add-on");
    }
    expect(repo.createVenue).not.toHaveBeenCalled();
  });

  it("applies the same rules when a venue is edited", async () => {
    repo.findVenueById.mockResolvedValue(saved);

    const refused = await call(VenueCtrl.updateVenue, hours([projector]), {
      id: "v1",
    });
    expect(refused.statusCode).toBe(400);
    expect(repo.updateVenue).not.toHaveBeenCalled();

    const ok = await call(
      VenueCtrl.updateVenue,
      hours(
        [{ ...projector, value: 0 }],
        [{ id: "s", name: "Staff", value: 500 }],
      ),
      { id: "v1" },
    );
    expect(ok.statusCode).toBe(200);
    expect(repo.updateVenue).toHaveBeenCalledTimes(1);
  });

  it("leaves operatingHours without builder items alone", async () => {
    const { statusCode } = await call(VenueCtrl.createVenue, {
      name: "Pine Hall",
      status: "draft",
      operatingHours: { mon: "9-5" },
    });

    expect(statusCode).toBe(201);
  });
});
