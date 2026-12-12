import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import app from "../src/app";
import { prisma } from "../src/utils/prisma";
import { signTestSession } from "./helpers/test-session";

/** api#646: reels by where the viewer is. */
describe("GET /api/v1/feed/reels", () => {
  const runId = Math.random().toString(36).slice(2, 8);
  const users: { id: string; token: string }[] = [];
  const ids: Record<string, string> = {};
  const here = { country: "PH", city: "Cebu City" };

  const as = (u: { token: string }) => ({
    Authorization: `Bearer ${u.token}`,
  });

  /** Every page, as the names of this run's posts. */
  const reels = async (u?: { token: string }, limit = 50) => {
    const found: { name: string; nearness: string; location: unknown }[] = [];
    let cursor: string | undefined;
    do {
      const req = request(app)
        .get("/api/v1/feed/reels")
        .query({ ...here, limit, ...(cursor ? { cursor } : {}) });
      const res = await (u ? req.set(as(u)) : req);
      expect(res.status).toBe(200);
      for (const post of res.body.data) {
        const name = Object.keys(ids).find((k) => ids[k] === post.id);
        if (name) {
          found.push({
            name,
            nearness: post.nearness,
            location: post.location,
          });
        }
      }
      cursor = res.body.nextCursor ?? undefined;
    } while (cursor);
    return found;
  };

  beforeAll(async () => {
    for (const tag of ["author", "viewer"]) {
      const user = await prisma.user.create({
        data: {
          email: `reels_${tag}_${runId}@test.com`,
          username: `reels_${tag}_${runId}`,
          password: "pw",
          roleType: [],
          name: `Reels ${tag}`,
        },
      });
      users.push({
        id: user.id,
        token: signTestSession({ userId: user.id, email: user.email }),
      });
    }
    // Oldest first, so the newest is the farthest away.
    const posts: [string, string | null, string, string?][] = [
      ["city", "Cebu City", "PH"],
      ["province", "Toledo City", "PH"],
      ["country", "Baguio City", "PH"],
      ["abroad", "Tokyo", "JP"],
      ["photo", "Cebu City", "PH", "https://example.com/a.jpg"],
    ];
    for (const [i, [name, city, country, media]] of posts.entries()) {
      const post = await prisma.post.create({
        data: {
          authorId: users[0].id,
          type: "citizen_experience",
          tab: "community",
          content: name,
          mediaUrls: [media ?? "https://example.com/a.MP4?sig=1"],
          locationCity: city,
          locationCountry: country,
          createdAt: new Date(Date.now() - (posts.length - i) * 60_000),
        },
      });
      ids[name] = post.id;
    }
  });

  afterAll(async () => {
    await prisma.user.deleteMany({
      where: { id: { in: users.map((u) => u.id) } },
    });
  });

  it("lists videos from the viewer's city outwards", async () => {
    const found = await reels(undefined, 1);
    expect(found.map((f) => [f.name, f.nearness])).toEqual([
      ["city", "city"],
      ["province", "province"],
      ["country", "country"],
      ["abroad", "elsewhere"],
    ]);
    expect(found[0].location).toEqual({
      city: "Cebu City",
      province: null,
      country: "PH",
    });
  });

  it("puts the reels already seen after the unseen ones", async () => {
    const [, viewer] = users;
    await prisma.postView.create({
      data: { postId: ids.city, userId: viewer.id },
    });
    expect((await reels(viewer)).map((f) => f.name)).toEqual([
      "province",
      "country",
      "abroad",
      "city",
    ]);
  });

  it("needs a country", async () => {
    const res = await request(app).get("/api/v1/feed/reels?city=Cebu");
    expect(res.status).toBe(400);
  });

  it("keeps a city the poster picks, and shows it on the post", async () => {
    const [author] = users;
    const foxer = {
      token: signTestSession({ userId: author.id, roleType: ["venueFoxer"] }),
    };
    const post = (country: string) =>
      request(app)
        .post("/api/v1/feed")
        .set(as(foxer))
        .send({
          type: "citizen_experience",
          content: "Picked",
          location: { city: "Davao City", country },
        });

    expect((await post("Narnia")).status).toBe(400);
    const made = await post("Philippines");
    expect(made.status).toBe(201);
    const res = await request(app).get(`/api/v1/feed/${made.body.data.id}`);
    expect(res.body.data.location).toEqual({
      city: "Davao City",
      province: null,
      country: "PH",
    });
  });
});
