import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * api#600: the Supplier asked to join a package previews the whole plan
 * before answering. Only that line's Supplier may look, and the only price
 * in the preview is their own line's: never another Supplier's, the host's
 * markup or the fees. Prisma is stubbed; the service and repository are real.
 */

const db = vi.hoisted(() => ({
  eventTemplateAsset: { findUnique: vi.fn() },
  eventTemplateService: { findUnique: vi.fn() },
  eventTemplateVenue: { findUnique: vi.fn() },
  eventTemplate: { findUnique: vi.fn() },
}));
vi.mock("../src/utils/prisma", () => ({ prisma: db }));

const { default: EventTemplateSvc } =
  await import("../src/modules/event-template/event-template.service");

const MAYOR = "mayor-1";

const venueLine = (over: Record<string, unknown> = {}) => ({
  templateId: "tpl-1",
  matched: true,
  matchRequestStatus: "pending",
  agreedPrice: { toString: () => "52000" },
  currency: "PHP",
  venue: { mayorId: MAYOR },
  ...over,
});

const pkg = {
  id: "tpl-1",
  name: "Garden Party",
  description: "An evening in the garden.",
  category: "social",
  status: "draft",
  targetCity: "Dasmariñas",
  targetState: "Cavite",
  targetCountry: "Philippines",
  maxAttendees: 100,
  images: [{ url: "https://img/1.jpg" }],
  owner: { id: "host-1", name: "Host Reyes", imgId: null },
  place: null,
  cancellationPolicy: { name: "Flexible", description: null },
  templateVenues: [
    {
      id: "line-venue",
      description: null,
      isOptional: false,
      matched: true,
      matchRequestStatus: "pending",
      venue: {
        id: "v1",
        name: "Bella Vista Ranch",
        city: "Dasmariñas",
        state: "Cavite",
        capacity: 200,
      },
    },
  ],
  templateAssets: [
    {
      id: "line-speakers",
      description: null,
      isOptional: true,
      matched: true,
      matchRequestStatus: "accepted",
      quantity: 2,
      asset: { id: "a1", name: "Speakers", category: "audio" },
    },
  ],
  templateServices: [
    {
      id: "line-dj",
      description: "A DJ for the night",
      isOptional: false,
      matched: false,
      matchRequestStatus: "pending",
      service: null,
    },
  ],
};

beforeEach(() => {
  vi.clearAllMocks();
  db.eventTemplateVenue.findUnique.mockResolvedValue(venueLine());
  db.eventTemplate.findUnique.mockResolvedValue(pkg);
});

const preview = (over: Record<string, unknown> = {}) =>
  EventTemplateSvc.getMatchPreview({
    matchId: "line-venue",
    type: "venue",
    supplierId: MAYOR,
    ...over,
  } as Parameters<typeof EventTemplateSvc.getMatchPreview>[0]);

describe("getMatchPreview", () => {
  it("shows the Mayor the whole plan, with their own price", async () => {
    const r = await preview();
    expect(r.request).toEqual({
      id: "line-venue",
      type: "venue",
      status: "pending",
      agreedPrice: "52000",
      currency: "PHP",
    });
    expect(r.package).toMatchObject({
      name: "Garden Party",
      description: "An evening in the garden.",
      city: "Dasmariñas",
      state: "Cavite",
      maxAttendees: 100,
      images: ["https://img/1.jpg"],
      host: { name: "Host Reyes" },
    });
    expect(r.items).toEqual([
      expect.objectContaining({
        id: "line-venue",
        name: "Bella Vista Ranch",
        isYours: true,
      }),
      expect.objectContaining({
        id: "line-speakers",
        name: "Speakers",
        quantity: 2,
        isOptional: true,
        status: "accepted",
        isYours: false,
      }),
      expect.objectContaining({
        id: "line-dj",
        name: "A DJ for the night",
        status: "open",
        isYours: false,
      }),
    ]);
  });

  it("never reads another Supplier's price, the markup or the fees", async () => {
    await preview();
    const query = JSON.stringify(db.eventTemplate.findUnique.mock.calls[0][0]);
    for (const secret of [
      "agreedPrice",
      "hostMarkupPct",
      "platformFeePct",
      "price",
    ]) {
      expect(query).not.toContain(secret);
    }
  });

  it("is only for the line's own Supplier", async () => {
    await expect(preview({ supplierId: "someone-else" })).rejects.toMatchObject(
      { status: 404 },
    );
    expect(db.eventTemplate.findUnique).not.toHaveBeenCalled();
  });

  it("checks a gear line against its owner, not a venue's Mayor", async () => {
    db.eventTemplateAsset.findUnique.mockResolvedValue({
      ...venueLine(),
      venue: undefined,
      asset: { ownerId: "gear-owner" },
    });
    await expect(
      preview({ type: "asset", matchId: "line-speakers" }),
    ).rejects.toMatchObject({ status: 404 });
    const r = await preview({
      type: "asset",
      matchId: "line-speakers",
      supplierId: "gear-owner",
    });
    expect(r.items.find((i) => i.isYours)?.id).toBe("line-speakers");
  });

  it("says not found for a missing or unmatched line", async () => {
    db.eventTemplateVenue.findUnique.mockResolvedValueOnce(null);
    await expect(preview()).rejects.toMatchObject({ status: 404 });
    db.eventTemplateVenue.findUnique.mockResolvedValueOnce(
      venueLine({ matched: false }),
    );
    await expect(preview()).rejects.toMatchObject({ status: 404 });
  });
});
