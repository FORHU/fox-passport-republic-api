import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * api#824: a post's event names the package it was made from as
 * `templateId`, so a reel's I'm in can open the package and its dates. Only a
 * public, published package is named; the raw template is never sent.
 * Prisma is stubbed.
 */

const prisma = vi.hoisted(() => ({
  savedPost: { findMany: vi.fn() },
  postLike: { groupBy: vi.fn() },
  post: { findMany: vi.fn(() => Promise.resolve([])) },
}));
vi.mock("../src/utils/prisma", () => ({ prisma }));

const { default: FeedRepo } =
  await import("../src/modules/feed/feed.repository");

const savedWithEvent = (
  postId: string,
  template: {
    id: string;
    isPublic: boolean;
    status: string;
    templateVenues?: { id: string }[];
    templateServices?: { service: { category: string } | null }[];
    templateAssets?: { asset: { category: string } | null }[];
  } | null,
) => ({
  postId,
  userId: "viewer",
  post: {
    id: postId,
    likes: [],
    author: { deletedAt: null, passport: null },
    event: { id: `event-${postId}`, name: "Golden Hour", template },
  },
});

beforeEach(() => {
  vi.clearAllMocks();
  prisma.postLike.groupBy.mockResolvedValue([]);
});

describe("feed post event templateId", () => {
  it("asks for the template's id, visibility, status and item categories", async () => {
    prisma.savedPost.findMany.mockResolvedValue([]);
    await FeedRepo.findSavedPosts("viewer");
    const args = prisma.savedPost.findMany.mock.calls[0][0];
    expect(args.include.post.include.event.select.template).toEqual({
      select: {
        id: true,
        isPublic: true,
        status: true,
        templateVenues: { select: { id: true }, take: 1 },
        templateServices: {
          select: { service: { select: { category: true } } },
        },
        templateAssets: { select: { asset: { select: { category: true } } } },
      },
    });
  });

  it("names a public, published package and drops the raw template", async () => {
    prisma.savedPost.findMany.mockResolvedValue([
      savedWithEvent("a", { id: "pkg-1", isPublic: true, status: "published" }),
    ]);
    const { posts } = await FeedRepo.findSavedPosts("viewer");
    expect(posts[0].event).toEqual({
      id: "event-a",
      name: "Golden Hour",
      templateId: "pkg-1",
      categories: [],
    });
  });

  it("says which categories the package contains, once each (api#868)", async () => {
    prisma.savedPost.findMany.mockResolvedValue([
      savedWithEvent("a", {
        id: "pkg-1",
        isPublic: true,
        status: "published",
        templateVenues: [{ id: "tv1" }],
        templateServices: [
          { service: { category: "dj" } },
          { service: { category: "photography" } },
          { service: { category: "dj" } },
          // Still waiting for its listing: no category yet.
          { service: null },
        ],
        templateAssets: [{ asset: { category: "lighting" } }, { asset: null }],
      }),
      // A private package still says what it contains, not which it is.
      savedWithEvent("b", {
        id: "pkg-2",
        isPublic: false,
        status: "published",
        templateServices: [{ service: { category: "catering" } }],
      }),
      savedWithEvent("c", null),
    ]);
    const { posts } = await FeedRepo.findSavedPosts("viewer");
    expect(posts[0].event?.categories).toEqual([
      "venues",
      "dj",
      "photography",
      "lighting",
    ]);
    expect(posts[1].event).toMatchObject({
      templateId: null,
      categories: ["catering"],
    });
    expect(posts[2].event?.categories).toEqual([]);
  });

  it("keeps a private, unpublished or missing package null", async () => {
    prisma.savedPost.findMany.mockResolvedValue([
      savedWithEvent("private", {
        id: "pkg-2",
        isPublic: false,
        status: "published",
      }),
      savedWithEvent("draft", { id: "pkg-3", isPublic: true, status: "draft" }),
      savedWithEvent("none", null),
    ]);
    const { posts } = await FeedRepo.findSavedPosts("viewer");
    expect(posts.map((p) => p.event?.templateId)).toEqual([null, null, null]);
    for (const post of posts) {
      expect(post.event).not.toHaveProperty("template");
    }
  });

  it("leaves a post without an event alone", async () => {
    prisma.savedPost.findMany.mockResolvedValue([
      {
        postId: "plain",
        userId: "viewer",
        post: {
          id: "plain",
          likes: [],
          author: { deletedAt: null, passport: null },
          event: null,
        },
      },
    ]);
    const { posts } = await FeedRepo.findSavedPosts("viewer");
    expect(posts[0].event).toBeNull();
  });
});
