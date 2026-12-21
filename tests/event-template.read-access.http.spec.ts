import { describe, it, expect, vi, beforeEach } from "vitest";
import request from "supertest";
import { signTestSession } from "./helpers/test-session";

/**
 * Who may read a package through GET /event-templates and /:id. Both need
 * only a session, so the service decides: the owner and admins see all of
 * it; a Supplier on one of its lines may read it; anyone else only once it is
 * published. Only the owner and admins see why a Supplier declined, their
 * note, and when they were asked. The repository is stubbed: the route,
 * guard, controller and service are real.
 */

const repo = vi.hoisted(() => ({
  findTemplateById: vi.fn(),
  needsNewPin: vi.fn(async () => false),
  findAllTemplates: vi.fn(),
}));
vi.mock("../src/modules/event-template/event-template.repository", () => ({
  default: repo,
}));

// An in-memory Redis, so the cache case below runs without a Redis server
// (CI has none). The rate limiter's commands reject and it falls back to
// in-memory counters, as it does when Redis is down.
const redis = vi.hoisted(() => {
  const store = new Map<string, string>();
  return {
    store,
    client: {
      get: vi.fn(async (k: string) => store.get(k) ?? null),
      set: vi.fn(async (k: string, v: string) => {
        store.set(k, v);
        return "OK";
      }),
      incr: vi.fn(async (k: string) => {
        const next = Number(store.get(k) ?? "0") + 1;
        store.set(k, String(next));
        return next;
      }),
      del: vi.fn(async (keys: string[]) => {
        keys.forEach((k) => store.delete(k));
        return keys.length;
      }),
      sendCommand: vi.fn(async () => {
        throw new Error("Redis unavailable in tests");
      }),
    },
  };
});
vi.mock("../src/utils/redis.util", () => ({
  default: { initialize: async () => {}, getClient: () => redis.client },
}));

const { default: app } = await import("../src/app");
const { default: EventTemplateSvc } =
  await import("../src/modules/event-template/event-template.service");
const { default: PassportSvc } =
  await import("../src/modules/passport/passport.service");

const bearer = (userId: string, systemRole?: string) =>
  `Bearer ${signTestSession({
    userId,
    email: `${userId}@test.local`,
    roleType: ["eventFoxer"],
    ...(systemRole && { systemRole }),
  })}`;

const draft = () => ({
  id: "t1",
  ownerId: "foxer",
  name: "Fiesta Birthday",
  status: "draft",
  isPublic: false,
  templateVenues: [
    {
      id: "tv1",
      matched: true,
      matchRequestStatus: "accepted",
      requestedAt: "2026-12-01T00:00:00.000Z",
      venue: { id: "v1", name: "Sky Hall", mayorId: "venue-owner" },
    },
  ],
  templateAssets: [
    {
      id: "ta1",
      matched: true,
      matchRequestStatus: "declined",
      declineReason: "price_too_low",
      declineNote: "Too far below my rate",
      requestedAt: "2026-12-01T00:00:00.000Z",
      remindedAt: "2026-12-03T00:00:00.000Z",
      asset: { id: "a1", name: "Speakers", ownerId: "gear-owner" },
    },
  ],
  templateServices: [],
});

beforeEach(async () => {
  vi.clearAllMocks();
  // Each case reads its own rows; the 120 s cache would serve the last one.
  redis.store.clear();
  // Pricing and the featured sort read other tables; not what these check.
  vi.spyOn(EventTemplateSvc, "withBreakdownForDisplay").mockImplementation(
    async (t) => t as never,
  );
  vi.spyOn(EventTemplateSvc, "withBreakdownsForDisplay").mockImplementation(
    async (ts) => ts as never,
  );
  vi.spyOn(PassportSvc, "sortByFeaturedPerk").mockImplementation(
    async (ts) => ts as never,
  );
  repo.findTemplateById.mockImplementation(async () => draft());
  repo.findAllTemplates.mockImplementation(async () => ({
    templates: [draft()],
    total: 1,
  }));
});

describe("GET /api/v1/event-templates/:id", () => {
  it("gives the owner the draft with every answer detail", async () => {
    const res = await request(app)
      .get("/api/v1/event-templates/t1")
      .set("Authorization", bearer("foxer"));

    expect(res.status).toBe(200);
    const line = res.body.template.templateAssets[0];
    expect(line.declineReason).toBe("price_too_low");
    expect(line.declineNote).toBe("Too far below my rate");
    expect(line.requestedAt).toBe("2026-12-01T00:00:00.000Z");
  });

  it("answers 404 to anyone else for a draft, as if it didn't exist", async () => {
    const res = await request(app)
      .get("/api/v1/event-templates/t1")
      .set("Authorization", bearer("stranger"));

    expect(res.status).toBe(404);
    expect(res.body.template).toBeUndefined();
  });

  it("lets a Supplier on a line read the draft, without the answer details", async () => {
    const res = await request(app)
      .get("/api/v1/event-templates/t1")
      .set("Authorization", bearer("venue-owner"));

    expect(res.status).toBe(200);
    const line = res.body.template.templateAssets[0];
    expect(line.matchRequestStatus).toBe("declined");
    for (const field of [
      "declineReason",
      "declineNote",
      "requestedAt",
      "remindedAt",
    ]) {
      expect(line).not.toHaveProperty(field);
    }
    expect(res.body.template.templateVenues[0].venue.name).toBe("Sky Hall");
  });

  it("gives an admin the draft with every answer detail", async () => {
    const res = await request(app)
      .get("/api/v1/event-templates/t1")
      .set("Authorization", bearer("boss", "admin"));

    expect(res.status).toBe(200);
    expect(res.body.template.templateAssets[0].declineNote).toBe(
      "Too far below my rate",
    );
  });

  it("lets anyone signed in read a published package, without the answer details", async () => {
    repo.findTemplateById.mockImplementation(async () => ({
      ...draft(),
      status: "published",
      isPublic: true,
    }));
    const res = await request(app)
      .get("/api/v1/event-templates/t1")
      .set("Authorization", bearer("stranger"));

    expect(res.status).toBe(200);
    expect(res.body.template.templateAssets[0]).not.toHaveProperty(
      "declineReason",
    );
  });
});

describe("GET /api/v1/event-templates", () => {
  it("lists every one of the owner's own packages, answers included", async () => {
    const res = await request(app)
      .get("/api/v1/event-templates?ownerId=foxer")
      .set("Authorization", bearer("foxer"));

    expect(res.status).toBe(200);
    expect(repo.findAllTemplates).toHaveBeenCalledWith(
      expect.not.objectContaining({ status: expect.anything() }),
    );
    expect(res.body.templates[0].templateAssets[0].declineNote).toBe(
      "Too far below my rate",
    );
  });

  it("lists only published packages of someone else, without the answer details", async () => {
    const res = await request(app)
      .get("/api/v1/event-templates?ownerId=foxer")
      .set("Authorization", bearer("stranger"));

    expect(res.status).toBe(200);
    expect(repo.findAllTemplates).toHaveBeenCalledWith(
      expect.objectContaining({ ownerId: "foxer", status: "published" }),
    );
    expect(res.body.templates[0].templateAssets[0]).not.toHaveProperty(
      "declineNote",
    );
  });

  it("lists only published packages when no owner is asked for", async () => {
    await request(app)
      .get("/api/v1/event-templates")
      .set("Authorization", bearer("foxer"));

    expect(repo.findAllTemplates).toHaveBeenCalledWith(
      expect.objectContaining({ status: "published" }),
    );
  });

  it("shares the cached rows without leaking a redaction back to the owner", async () => {
    await request(app)
      .get("/api/v1/event-templates/t1")
      .set("Authorization", bearer("venue-owner"));
    const res = await request(app)
      .get("/api/v1/event-templates/t1")
      .set("Authorization", bearer("foxer"));

    expect(repo.findTemplateById).toHaveBeenCalledTimes(1);
    expect(res.body.template.templateAssets[0].declineNote).toBe(
      "Too far below my rate",
    );
  });

  it("lists everything for an admin", async () => {
    const res = await request(app)
      .get("/api/v1/event-templates?ownerId=foxer")
      .set("Authorization", bearer("boss", "admin"));

    expect(repo.findAllTemplates).toHaveBeenCalledWith(
      expect.not.objectContaining({ status: expect.anything() }),
    );
    expect(res.body.templates[0].templateAssets[0].declineNote).toBe(
      "Too far below my rate",
    );
  });
});
