import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";

/**
 * api#901: deleting an account removes its Facebook connection, tokens
 * included, and asks Meta to withdraw the grant, the way disconnecting does.
 * Revoking is best effort: deletion never fails because Meta refused.
 */

vi.mock("../src/config", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/config")>()),
  FACEBOOK_APP_ID: "1234567890",
  FACEBOOK_APP_SECRET: "test-app-secret",
  FACEBOOK_PAGES_APP_ID: "5550001111",
  FACEBOOK_PAGES_APP_SECRET: "test-pages-secret",
  FACEBOOK_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
}));

// Nothing here stores documents; keep S3 off the network.
vi.mock("@aws-sdk/client-s3", async (orig) => {
  const real = await orig<typeof import("@aws-sdk/client-s3")>();
  return {
    ...real,
    S3Client: class {
      middlewareStack = { add: vi.fn(), addRelativeTo: vi.fn() };
      send = vi.fn(async () => ({}));
    },
  };
});

const graph = vi.hoisted(() => ({ revokePermissions: vi.fn() }));
vi.mock(
  "../src/modules/facebook/facebook-graph.service",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("../src/modules/facebook/facebook-graph.service")
      >();
    return {
      ...actual,
      default: { ...actual.default, ...graph },
    };
  },
);

import { prisma } from "../src/utils/prisma";
import { encryptToken } from "../src/utils/token-crypto";
import AccountDeletionSvc from "../src/modules/account-deletion/account-deletion.service";

const KEY = Buffer.alloc(32, 7).toString("base64");

describe("account deletion and a Facebook connection (api#901)", () => {
  const run = Math.random().toString(36).slice(2, 8);
  const made: string[] = [];

  const person = async (tag: string) => {
    const u = await prisma.user.create({
      data: {
        email: `fbdel_${tag}_${run}@test.com`,
        password: "pw",
        name: `Fb ${tag}`,
      },
    });
    made.push(u.id);
    return u.id;
  };

  const connect = (userId: string) =>
    prisma.facebookConnection.create({
      data: {
        userId,
        facebookUserId: `fb_${userId}`,
        facebookUserName: "Juan on Facebook",
        userAccessTokenEnc: encryptToken("user-token-901", KEY),
        pageId: "page_1",
        pageName: "Juan's Page",
        pageAccessTokenEnc: encryptToken("page-token-901", KEY),
        grantedScopes: ["pages_manage_posts"],
      },
    });

  beforeEach(() => {
    graph.revokePermissions.mockReset();
  });

  afterAll(async () => {
    await prisma.facebookShare.deleteMany({ where: { userId: { in: made } } });
    await prisma.post.deleteMany({ where: { authorId: { in: made } } });
    await prisma.facebookConnection.deleteMany({
      where: { userId: { in: made } },
    });
    await prisma.user.deleteMany({ where: { id: { in: made } } });
  });

  it("removes the connection and its tokens, revokes the grant and keeps share history", async () => {
    const id = await person("connected");
    await connect(id);
    const post = await prisma.post.create({
      data: {
        authorId: id,
        content: "a reel",
        type: "citizen_experience",
        tab: "community",
      },
    });
    await prisma.facebookShare.create({
      data: { postId: post.id, userId: id, pageId: "page_1" },
    });

    const result = await AccountDeletionSvc.anonymize(id);

    expect(result.facebookDisconnected).toBe(true);
    expect(
      await prisma.facebookConnection.findUnique({ where: { userId: id } }),
    ).toBeNull();
    expect(graph.revokePermissions).toHaveBeenCalledTimes(1);
    expect(graph.revokePermissions).toHaveBeenCalledWith("user-token-901");
    expect(await prisma.facebookShare.count({ where: { userId: id } })).toBe(1);
  });

  it("still deletes the account and the connection when Meta refuses", async () => {
    const id = await person("refused");
    await connect(id);
    graph.revokePermissions.mockRejectedValue(new Error("token expired"));

    const result = await AccountDeletionSvc.anonymize(id);

    expect(result.facebookDisconnected).toBe(true);
    expect(
      await prisma.facebookConnection.findUnique({ where: { userId: id } }),
    ).toBeNull();
    expect(
      (await prisma.user.findUniqueOrThrow({ where: { id } })).deletedAt,
    ).not.toBeNull();
  });

  it("asks Meta nothing for an account that never connected", async () => {
    const id = await person("plain");

    const result = await AccountDeletionSvc.anonymize(id);

    expect(result.facebookDisconnected).toBe(false);
    expect(graph.revokePermissions).not.toHaveBeenCalled();
  });
});
