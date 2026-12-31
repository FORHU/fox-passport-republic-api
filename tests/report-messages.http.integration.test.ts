import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import { prisma } from "../src/utils/prisma";
import { createTestToken } from "./setup";
import app from "../src/app";

/**
 * Reporting a message in a chat: the reporter must be in the chat, and what
 * the message said is kept on the report, so admins can still read it after
 * it is deleted. Real database.
 */

const runId = `rptmsg-${Date.now()}`;

describe("reporting a message", () => {
  let ana = "";
  let ben = "";
  let outsider = "";
  let admin = "";
  let chatId = "";
  let textId = "";
  let voiceId = "";
  let systemId = "";
  const people = () => [ana, ben, outsider, admin];

  const user = async (tag: string) =>
    (
      await prisma.user.create({
        data: { email: `${tag}.${runId}@example.com`, name: tag },
      })
    ).id;
  const auth = (userId: string, role: "user" | "admin" = "user") =>
    `Bearer ${createTestToken(userId, `${userId}@example.com`, [], role)}`;
  const report = (as: string, targetId: string) =>
    request(app)
      .post("/api/v1/reports")
      .set("Authorization", auth(as))
      .send({ targetType: "message", targetId, reason: "Harassment" });

  beforeAll(async () => {
    [ana, ben, outsider, admin] = await Promise.all(
      ["ana", "ben", "outsider", "admin"].map(user),
    );
    chatId = (
      await prisma.conversation.create({
        data: {
          name: `Night ${runId}`,
          isGroup: true,
          initiatorId: ana,
          status: "accepted",
          participants: { create: [{ userId: ana }, { userId: ben }] },
        },
      })
    ).id;
    const message = (data: object) =>
      prisma.message
        .create({ data: { conversationId: chatId, senderId: ben, ...data } })
        .then((m) => m.id);
    textId = await message({ content: "Something nasty" });
    voiceId = await message({
      content: "",
      attachmentUrls: [`https://cdn.test/${runId}/voice.m4a`],
      voiceDurationMs: 4000,
    });
    systemId = await message({ content: "Ben joined", type: "system" });
  });

  afterAll(async () => {
    await prisma.report.deleteMany({ where: { reporterId: { in: people() } } });
    await prisma.conversation.deleteMany({ where: { id: chatId } });
    await prisma.user.deleteMany({ where: { id: { in: people() } } });
  });

  it("files a report on someone else's message in my chat", async () => {
    const res = await report(ana, textId);
    expect(res.status).toBe(201);
    expect(res.body.data.snapshot).toMatchObject({
      content: "Something nasty",
      sender: { id: ben, name: "ben" },
      conversation: { id: chatId, isGroup: true, kind: "group" },
    });
  });

  it("keeps a voice note's file and length", async () => {
    const res = await report(ana, voiceId);
    expect(res.status).toBe(201);
    expect(res.body.data.snapshot).toMatchObject({
      attachmentUrls: [`https://cdn.test/${runId}/voice.m4a`],
      voiceDurationMs: 4000,
    });
  });

  it("answers not found to someone who is not in the chat", async () => {
    expect((await report(outsider, textId)).status).toBe(404);
  });

  it("refuses my own message, a system line and an unknown id", async () => {
    const own = await prisma.message.create({
      data: { conversationId: chatId, senderId: ana, content: "Mine" },
    });
    expect((await report(ana, own.id)).status).toBe(400);
    expect((await report(ana, systemId)).status).toBe(404);
    expect(
      (await report(ana, "00000000-0000-0000-0000-000000000000")).status,
    ).toBe(404);
  });

  it("shows admins what was said, also once the message is deleted", async () => {
    await prisma.message.delete({ where: { id: textId } });
    const res = await request(app)
      .get("/api/v1/admin/reports?targetType=message")
      .set("Authorization", auth(admin, "admin"));
    expect(res.status).toBe(200);
    const row = res.body.data.find(
      (r: { targetId: string }) => r.targetId === textId,
    );
    expect(row.target).toMatchObject({
      id: textId,
      content: "Something nasty",
      deleted: true,
      sender: { name: "ben" },
    });
    expect(res.body.counts.message).toBeGreaterThanOrEqual(2);
    const voice = res.body.data.find(
      (r: { targetId: string }) => r.targetId === voiceId,
    );
    expect(voice.target.deleted).toBe(false);
  });
});
