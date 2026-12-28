import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import { prisma } from "../src/utils/prisma";
import { createTestToken } from "./setup";
import app from "../src/app";

/**
 * api#971: the Events row on Home, over HTTP (api#890). `GET /feed` with
 * `categories=events` keeps the posts of a public, published package's event
 * and its owner's own posts; who sees which of them depends on the post's
 * visibility, on who follows whom, and on what the viewer hid. Real database.
 */

const runId = `evfeed${Math.random().toString(36).slice(2, 8)}`;
const hoursAgo = (n: number) => new Date(Date.now() - n * 3_600_000);

describe("the events feed over HTTP", () => {
  const ids: Record<string, string> = {};
  const posts: Record<string, string> = {};

  const user = async (key: string) => {
    ids[key] = (
      await prisma.user.create({
        data: {
          email: `${key}_${runId}@test.com`,
          username: `${key}_${runId}`,
          password: "pw",
          roleType: [],
          name: key,
        },
      })
    ).id;
  };
  const post = async (
    key: string,
    authorId: string,
    extra: Record<string, unknown> = {},
  ) => {
    posts[key] = (
      await prisma.post.create({
        data: {
          authorId,
          type: "citizen_experience",
          tab: "community",
          content: `${key} ${runId}`,
          ...extra,
        },
      })
    ).id;
  };
  const auth = (userId: string) =>
    `Bearer ${createTestToken(userId, `${userId}@example.com`)}`;
  /** The feed's posts for `search`, as `viewer` (nobody when not given). */
  const feed = (
    query: Record<string, string | number> = {},
    viewer?: string,
  ) => {
    const req = request(app)
      .get("/api/v1/feed")
      .query({
        categories: "events",
        search: runId,
        mode: "recent",
        limit: 50,
        ...query,
      });
    return viewer ? req.set("Authorization", auth(viewer)) : req;
  };
  const keysOf = (body: { data: { id: string }[] }) => {
    const byId = Object.fromEntries(
      Object.entries(posts).map(([key, id]) => [id, key]),
    );
    return body.data.map((p) => byId[p.id]);
  };

  beforeAll(async () => {
    for (const key of ["foxer", "citizen", "follower", "reader"]) {
      await user(key);
    }
    await prisma.eventTemplate.create({
      data: {
        ownerId: ids.foxer,
        name: `Open ${runId}`,
        description: "desc",
        category: "social",
        lat: 7.2,
        lng: 125.2,
        status: "published",
        isPublic: true,
      },
    });
    await prisma.follow.create({
      data: { followerId: ids.follower, followingId: ids.foxer },
    });

    await post("pubOld", ids.foxer, { createdAt: hoursAgo(3) });
    await post("pubMid", ids.foxer, { createdAt: hoursAgo(2) });
    await post("pubNew", ids.foxer, { createdAt: hoursAgo(1) });
    await post("followersOnly", ids.foxer, { visibility: "followers" });
    await post("onlyMe", ids.foxer, { visibility: "only_me" });
    await post("archived", ids.foxer, { isArchived: true });
    // Not about events, and not by an events owner.
    await post("plain", ids.citizen);
  });

  afterAll(async () => {
    const users = Object.values(ids);
    await prisma.post.deleteMany({ where: { authorId: { in: users } } });
    await prisma.eventTemplate.deleteMany({ where: { ownerId: ids.foxer } });
    await prisma.user.deleteMany({ where: { id: { in: users } } });
  });

  it("shows a visitor the owner's public posts, newest first, and nothing else", async () => {
    const res = await feed();
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(keysOf(res.body)).toEqual(["pubNew", "pubMid", "pubOld"]);
  });

  it("returns each post with its author", async () => {
    const res = await feed();
    expect(res.body.data[0]).toMatchObject({
      id: posts.pubNew,
      author: { id: ids.foxer },
    });
    expect(res.body.nextCursor).toBeNull();
  });

  it("is the whole feed when no category is asked for", async () => {
    const res = await feed({ categories: "" });
    expect(res.status).toBe(200);
    expect(keysOf(res.body)).toContain("plain");
  });

  it("leaves a followers-only post to people who follow its author", async () => {
    const outsider = await feed({}, ids.reader);
    expect(keysOf(outsider.body)).not.toContain("followersOnly");
    const follower = await feed({}, ids.follower);
    expect(keysOf(follower.body)).toContain("followersOnly");
  });

  it("leaves an only-me post to its author, and shows the author their own", async () => {
    for (const viewer of [undefined, ids.reader, ids.follower]) {
      expect(keysOf((await feed({}, viewer)).body)).not.toContain("onlyMe");
    }
    const own = await feed({}, ids.foxer);
    expect(keysOf(own.body)).toEqual(
      expect.arrayContaining(["onlyMe", "followersOnly", "pubNew"]),
    );
  });

  it("never shows an archived post, not even to its author", async () => {
    for (const viewer of [undefined, ids.foxer]) {
      expect(keysOf((await feed({}, viewer)).body)).not.toContain("archived");
    }
  });

  it("leaves out a post the viewer hid, for them only", async () => {
    await prisma.hiddenPost.create({
      data: { postId: posts.pubMid, userId: ids.reader },
    });
    const mine = await feed({}, ids.reader);
    expect(keysOf(mine.body)).toEqual(["pubNew", "pubOld"]);
    const other = await feed({}, ids.follower);
    expect(keysOf(other.body)).toContain("pubMid");
    const visitor = await feed();
    expect(keysOf(visitor.body)).toContain("pubMid");
  });

  it("pages through the feed without repeating a post", async () => {
    const first = await feed({ limit: 2 });
    expect(keysOf(first.body)).toEqual(["pubNew", "pubMid"]);
    expect(first.body.nextCursor).toEqual(expect.any(String));
    const second = await feed({ limit: 2, cursor: first.body.nextCursor });
    expect(second.status).toBe(200);
    expect(keysOf(second.body)).toEqual(["pubOld"]);
    expect(second.body.nextCursor).toBeNull();
  });

  it("answers 400 for a category it does not know, and for too many", async () => {
    const unknown = await feed({ categories: "events,nonsense" });
    expect(unknown.status).toBe(400);
    expect(unknown.body.message).toMatch(/Unknown category/);
    const many = await feed({
      categories: Array.from({ length: 21 }, (_, i) => `c${i}`).join(","),
    });
    expect(many.status).toBe(400);
  });

  it("ignores a category that is named twice", async () => {
    const res = await feed({ categories: "events, events" });
    expect(res.status).toBe(200);
    expect(keysOf(res.body)).toEqual(["pubNew", "pubMid", "pubOld"]);
  });

  it("clamps the page size into 1 to 50", async () => {
    const zero = await feed({ limit: 0 });
    expect(zero.status).toBe(200);
    expect(keysOf(zero.body)).toEqual(["pubNew"]);
    const negative = await feed({ limit: -5 });
    expect(negative.status).toBe(200);
    expect(keysOf(negative.body)).toEqual(["pubNew"]);
  });
});
