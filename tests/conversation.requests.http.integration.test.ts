import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import { prisma } from "../src/utils/prisma";
import { createTestToken } from "./setup";
import app from "../src/app";

/**
 * api#971: the routes that open and answer a chat between people, over HTTP:
 * who can be messaged, how a chat starts, answering a request, and the pinned
 * message. Real database.
 */

const runId = `convhttp-${Date.now()}`;

describe("chats between people over HTTP", () => {
  let anna = "";
  let ben = "";
  let carl = "";
  let foxer = "";
  const people = () => [anna, ben, carl, foxer];

  const user = async (tag: string, extra: Record<string, unknown> = {}) =>
    (
      await prisma.user.create({
        data: {
          email: `${tag}.${runId}@example.com`,
          name: tag,
          ...extra,
        },
      })
    ).id;
  const auth = (userId: string) =>
    `Bearer ${createTestToken(userId, `${userId}@example.com`)}`;
  const get = (path: string, as: string) =>
    request(app)
      .get(`/api/v1/conversations${path}`)
      .set("Authorization", auth(as));
  const post = (path: string, as: string, body: object = {}) =>
    request(app)
      .post(`/api/v1/conversations${path}`)
      .set("Authorization", auth(as))
      .send(body);

  /** A chat between two people, in the order the database keeps them. */
  const chat = async (
    a: string,
    b: string,
    over: Record<string, unknown> = {},
  ) => {
    const [userAId, userBId] = [a, b].sort();
    // A pair has one chat, so a test starts from a clean pair.
    await prisma.conversation.deleteMany({ where: { userAId, userBId } });
    return prisma.conversation.create({
      data: { userAId, userBId, initiatorId: a, ...over },
    });
  };

  beforeAll(async () => {
    [anna, ben, carl] = await Promise.all(
      ["anna", "ben", "carl"].map((t) => user(t)),
    );
    foxer = await user("foxer", { roleType: ["providerFoxer"] });
  });

  afterAll(async () => {
    await prisma.conversation.deleteMany({
      where: {
        OR: [{ userAId: { in: people() } }, { userBId: { in: people() } }],
      },
    });
    await prisma.block.deleteMany({ where: { blockerId: { in: people() } } });
    await prisma.user.deleteMany({ where: { id: { in: people() } } });
  });

  describe("GET /can-message/:userId", () => {
    it("says yes for another person", async () => {
      const res = await get(`/can-message/${ben}`, anna);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ success: true, data: { canMessage: true } });
    });

    it("says no for yourself", async () => {
      const res = await get(`/can-message/${anna}`, anna);
      expect(res.body.data.canMessage).toBe(false);
    });

    it("says no once either of them has blocked the other", async () => {
      await prisma.block.create({ data: { blockerId: carl, blockedId: anna } });
      expect(
        (await get(`/can-message/${carl}`, anna)).body.data.canMessage,
      ).toBe(false);
      expect(
        (await get(`/can-message/${anna}`, carl)).body.data.canMessage,
      ).toBe(false);
      await prisma.block.deleteMany({ where: { blockerId: carl } });
      expect(
        (await get(`/can-message/${carl}`, anna)).body.data.canMessage,
      ).toBe(true);
    });

    it("needs a sign-in", async () => {
      const res = await request(app).get(
        `/api/v1/conversations/can-message/${ben}`,
      );
      expect(res.status).toBe(401);
    });
  });

  describe("POST / (start a chat)", () => {
    it("answers 400 without who to message", async () => {
      expect((await post("/", anna, {})).status).toBe(400);
    });

    it("answers 400 for a chat with yourself", async () => {
      const res = await post("/", anna, { otherUserId: anna });
      expect(res.status).toBe(400);
      expect(res.body.message).toMatch(/yourself/);
    });

    it("asks two people with no chat yet to send a voice request first", async () => {
      const res = await post("/", anna, { otherUserId: ben });
      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({
        success: false,
        code: "VOICE_REQUEST_REQUIRED",
      });
      expect(
        await prisma.conversation.count({
          where: { userAId: { in: [anna, ben] }, userBId: { in: [anna, ben] } },
        }),
      ).toBe(0);
    });

    it("opens a typed chat at once when one of them is a Foxer", async () => {
      const res = await post("/", anna, { otherUserId: foxer });
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ status: "accepted" });
      const again = await post("/", anna, { otherUserId: foxer });
      expect(again.body.data.id).toBe(res.body.data.id);
    });

    it("answers 403 when one has blocked the other", async () => {
      await prisma.block.create({ data: { blockerId: ben, blockedId: foxer } });
      const res = await post("/", foxer, { otherUserId: ben });
      expect(res.status).toBe(403);
      expect(res.body.message).toMatch(/can't message/);
      await prisma.block.deleteMany({ where: { blockerId: ben } });
    });

    it("needs a sign-in", async () => {
      const res = await request(app)
        .post("/api/v1/conversations")
        .send({ otherUserId: ben });
      expect(res.status).toBe(401);
    });
  });

  describe("POST /inbox (a shared inbox thread)", () => {
    it("answers 400 when it names neither a venue nor an event", async () => {
      expect((await post("/inbox", anna, {})).status).toBe(400);
    });

    it("answers 400 when it names both", async () => {
      const res = await post("/inbox", anna, { venueId: "v", eventId: "e" });
      expect(res.status).toBe(400);
    });

    it("answers 404 for a venue that does not exist", async () => {
      const res = await post("/inbox", anna, { venueId: "does-not-exist" });
      expect(res.status).toBe(404);
    });

    it("answers 404 for an event that does not exist", async () => {
      const res = await post("/inbox", anna, { eventId: "does-not-exist" });
      expect(res.status).toBe(404);
    });
  });

  describe("GET /inbox/suppliers", () => {
    it("answers 400 without an event", async () => {
      expect((await get("/inbox/suppliers", anna)).status).toBe(400);
    });

    it("refuses someone who is not on the event's team", async () => {
      const res = await get("/inbox/suppliers?eventId=does-not-exist", anna);
      expect([400, 403, 404]).toContain(res.status);
      expect(res.body.data).toBeUndefined();
    });
  });

  describe("POST /:id/accept", () => {
    it("lets the person asked accept, once", async () => {
      const pending = await chat(anna, ben, { status: "pending" });
      const res = await post(`/${pending.id}/accept`, ben);
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({ status: "accepted" });
      expect(
        (
          await prisma.conversation.findUniqueOrThrow({
            where: { id: pending.id },
          })
        ).status,
      ).toBe("accepted");
      const again = await post(`/${pending.id}/accept`, ben);
      expect(again.status).toBe(404);
      expect(again.body.message).toMatch(/No pending message request/);
    });

    it("does not let the person who asked accept their own request", async () => {
      const pending = await chat(anna, carl, { status: "pending" });
      const res = await post(`/${pending.id}/accept`, anna);
      expect(res.status).toBe(404);
      expect(
        (
          await prisma.conversation.findUniqueOrThrow({
            where: { id: pending.id },
          })
        ).status,
      ).toBe("pending");
    });

    it("answers 403 for someone who is not in the chat, and keeps it pending", async () => {
      const pending = await chat(carl, ben, { status: "pending" });
      const res = await post(`/${pending.id}/accept`, anna);
      expect(res.status).toBe(403);
      expect(
        (
          await prisma.conversation.findUniqueOrThrow({
            where: { id: pending.id },
          })
        ).status,
      ).toBe("pending");
    });

    it("answers 404 for a chat that does not exist", async () => {
      expect((await post("/does-not-exist/accept", ben)).status).toBe(404);
    });

    it("needs a sign-in", async () => {
      const pending = await chat(anna, ben, { status: "pending" });
      const res = await request(app).post(
        `/api/v1/conversations/${pending.id}/accept`,
      );
      expect(res.status).toBe(401);
    });
  });

  describe("GET /:id/pinned-message", () => {
    it("is empty until something is pinned, then shows the pinned message", async () => {
      const c = await chat(anna, ben);
      const none = await get(`/${c.id}/pinned-message`, ben);
      expect(none.status).toBe(200);
      expect(none.body).toEqual({ success: true, data: null });

      const pinned = await prisma.message.create({
        data: {
          conversationId: c.id,
          senderId: anna,
          content: "Doors open at 7",
          pinnedAt: new Date(),
        },
      });
      const shown = await get(`/${c.id}/pinned-message`, ben);
      expect(shown.status).toBe(200);
      expect(shown.body.data).toMatchObject({
        id: pinned.id,
        content: "Doors open at 7",
      });
    });

    it("answers 403 for someone who is not in the chat", async () => {
      const c = await chat(anna, ben);
      const res = await get(`/${c.id}/pinned-message`, carl);
      expect(res.status).toBe(403);
      expect(res.body.data).toBeUndefined();
    });

    it("answers 404 for a chat that does not exist", async () => {
      expect((await get("/does-not-exist/pinned-message", anna)).status).toBe(
        404,
      );
    });

    it("needs a sign-in", async () => {
      const c = await chat(anna, ben);
      const res = await request(app).get(
        `/api/v1/conversations/${c.id}/pinned-message`,
      );
      expect(res.status).toBe(401);
    });
  });
});
