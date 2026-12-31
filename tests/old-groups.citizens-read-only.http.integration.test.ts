import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import { prisma } from "../src/utils/prisma";
import { createTestToken } from "./setup";
import app from "../src/app";

/**
 * A group chat made before groups were for Foxers only can still have
 * citizens in it. They read it and can leave, but only its Foxers send, so
 * citizens don't type to each other around the voice-only rule. Real
 * database.
 */

const runId = `oldgroup-${Date.now()}`;

describe("old groups with citizens in them", () => {
  let foxer = "";
  let ana = "";
  let ben = "";
  let groupId = "";
  let oldMessageId = "";
  const people = () => [foxer, ana, ben];

  const user = async (tag: string, extra: Record<string, unknown> = {}) =>
    (
      await prisma.user.create({
        data: { email: `${tag}.${runId}@example.com`, name: tag, ...extra },
      })
    ).id;
  const auth = (userId: string) =>
    `Bearer ${createTestToken(userId, `${userId}@example.com`)}`;
  const send = (as: string, content: string) =>
    request(app)
      .post(`/api/v1/conversations/${groupId}/messages`)
      .set("Authorization", auth(as))
      .send({ content });

  beforeAll(async () => {
    foxer = await user("foxer", { roleType: ["eventFoxer"] });
    [ana, ben] = await Promise.all([user("ana"), user("ben")]);
    // As one made before #987, straight in the database.
    groupId = (
      await prisma.conversation.create({
        data: {
          name: `Old crew ${runId}`,
          isGroup: true,
          initiatorId: ana,
          status: "accepted",
          participants: {
            create: [{ userId: foxer }, { userId: ana }, { userId: ben }],
          },
        },
      })
    ).id;
    oldMessageId = (
      await prisma.message.create({
        data: { conversationId: groupId, senderId: ana, content: "Hi all" },
      })
    ).id;
  });

  afterAll(async () => {
    await prisma.conversation.deleteMany({ where: { id: groupId } });
    await prisma.user.deleteMany({ where: { id: { in: people() } } });
  });

  it("keeps a citizen from sending", async () => {
    const res = await send(ana, "Hello?");
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("GROUP_FOXERS_ONLY");
  });

  it("keeps a citizen from rewording an old message", async () => {
    const res = await request(app)
      .patch(`/api/v1/conversations/${groupId}/messages/${oldMessageId}`)
      .set("Authorization", auth(ana))
      .send({ content: "Hi everyone" });
    expect(res.status).toBe(403);
  });

  it("lets its Foxer send", async () => {
    expect((await send(foxer, "Sound check at 5")).status).toBe(200);
  });

  it("marks it read only for a citizen, not for its Foxer", async () => {
    const row = async (as: string) =>
      (
        await request(app)
          .get("/api/v1/conversations")
          .set("Authorization", auth(as))
      ).body.data.find((c: { id: string }) => c.id === groupId);
    expect((await row(ben)).readOnly).toBe(true);
    expect((await row(foxer)).readOnly).toBeUndefined();
    // The citizen still reads it.
    const messages = await request(app)
      .get(`/api/v1/conversations/${groupId}/messages`)
      .set("Authorization", auth(ben));
    expect(messages.status).toBe(200);
  });

  it("lets a citizen leave", async () => {
    const res = await request(app)
      .delete(`/api/v1/conversations/${groupId}/participants/me`)
      .set("Authorization", auth(ben));
    expect(res.status).toBe(200);
  });

  it("lets a citizen who becomes a Foxer send again", async () => {
    await prisma.user.update({
      where: { id: ana },
      data: { roleType: ["venueFoxer"] },
    });
    expect((await send(ana, "I run a venue now")).status).toBe(200);
  });
});
