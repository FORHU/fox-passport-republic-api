import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import { prisma } from "../src/utils/prisma";
import { createTestToken } from "./setup";
import app from "../src/app";

/**
 * A group chat outside an event is typed, so only Foxers start one or are
 * added to one: a citizen in it would get around the voice-only rule between
 * citizens. Real database.
 */

const runId = `foxgroup-${Date.now()}`;

describe("group chats are for Foxers", () => {
  let citizen = "";
  let ana = "";
  let bo = "";
  let cy = "";
  let blocker = "";
  const people = () => [citizen, ana, bo, cy, blocker];

  const user = async (tag: string, extra: Record<string, unknown> = {}) =>
    (
      await prisma.user.create({
        data: { email: `${tag}.${runId}@example.com`, name: tag, ...extra },
      })
    ).id;
  const foxer = (tag: string) => user(tag, { roleType: ["providerFoxer"] });
  const auth = (userId: string) =>
    `Bearer ${createTestToken(userId, `${userId}@example.com`)}`;
  const post = (path: string, as: string, body: object) =>
    request(app)
      .post(`/api/v1/conversations${path}`)
      .set("Authorization", auth(as))
      .send(body);

  beforeAll(async () => {
    citizen = await user("citizen");
    [ana, bo, cy, blocker] = await Promise.all(
      ["ana", "bo", "cy", "blocker"].map(foxer),
    );
    await prisma.block.create({ data: { blockerId: blocker, blockedId: ana } });
  });

  afterAll(async () => {
    await prisma.conversation.deleteMany({
      where: { participants: { some: { userId: { in: people() } } } },
    });
    await prisma.block.deleteMany({ where: { blockerId: { in: people() } } });
    await prisma.user.deleteMany({ where: { id: { in: people() } } });
  });

  it("lets a Foxer start a group with other Foxers", async () => {
    const res = await post("/group", ana, {
      name: "Crew",
      participantIds: [bo, cy],
    });
    expect(res.status).toBe(200);
    expect(res.body.data.isGroup).toBe(true);
  });

  it("refuses a citizen who starts a group", async () => {
    const res = await post("/group", citizen, { participantIds: [ana, bo] });
    expect(res.status).toBe(403);
  });

  it("refuses a group with a citizen in it", async () => {
    const res = await post("/group", ana, { participantIds: [bo, citizen] });
    expect(res.status).toBe(403);
    expect(res.body.message).toMatch(/Only Foxers/);
  });

  it("refuses someone blocked either way", async () => {
    const res = await post("/group", ana, { participantIds: [bo, blocker] });
    expect(res.status).toBe(403);
  });

  it("refuses someone who isn't there", async () => {
    const res = await post("/group", ana, {
      participantIds: [bo, "00000000-0000-0000-0000-000000000000"],
    });
    expect(res.status).toBe(404);
  });

  it("adds only Foxers to a group", async () => {
    const made = await post("/group", ana, { participantIds: [bo, cy] });
    const id = made.body.data.id as string;
    expect(
      (await post(`/${id}/participants`, bo, { userIds: [citizen] })).status,
    ).toBe(403);
    expect(
      (await post(`/${id}/participants`, ana, { userIds: [blocker] })).status,
    ).toBe(403);
    const ok = await post(`/${id}/participants`, cy, { userIds: [blocker] });
    expect(ok.status).toBe(200);
  });
});
