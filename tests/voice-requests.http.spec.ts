import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import request from "supertest";
import type { RoleType } from "@prisma/client";
import app from "../src/app";
import { createTestToken } from "./setup";
import { prisma } from "../src/utils/prisma";
import { FFMPEG_PATH } from "../src/config";
import S3Svc from "../src/modules/s3/s3.service";
import BlockService from "../src/modules/block/block.service";
import VoiceRequestService from "../src/modules/voice-requests/voice-request.service";

const hasFfmpeg = spawnSync(FFMPEG_PATH, ["-version"]).status === 0;

/** Voice comments and private voice requests (api#810), free for now (api#814). */
describe.skipIf(!hasFfmpeg)("voice requests (HTTP)", () => {
  const run = Math.random().toString(36).slice(2, 8);
  type Person = { id: string; email: string };
  const people: Person[] = [];
  let clip: Buffer;

  const makeUser = async (
    name: string,
    coins = 0,
    purchasedCoins = 0,
    roleType: RoleType[] = [],
  ) => {
    const user = await prisma.user.create({
      data: {
        email: `vreq_${name}_${run}@test.com`,
        password: "pw",
        name,
        isEmailVerified: true,
        roleType,
        passport: { create: { coins, purchasedCoins } },
      },
      select: { id: true, email: true },
    });
    people.push(user);
    return user;
  };
  const auth = (u: Person) =>
    `Bearer ${createTestToken(u.id, u.email, [], "user")}`;
  const send = (from: Person, to: Person) =>
    request(app)
      .post("/api/v1/voice-requests")
      .set("Authorization", auth(from))
      .field("toId", to.id)
      .field("waveform", "[0.2,0.8]")
      .attach("file", clip, "hello.webm");
  const answer = (u: Person, id: string, what: "accept" | "decline") =>
    request(app)
      .post(`/api/v1/voice-requests/${id}/${what}`)
      .set("Authorization", auth(u));
  const tokens = async (u: Person) => {
    const p = await prisma.passport.findUniqueOrThrow({
      where: { userId: u.id },
    });
    return [p.coins, p.purchasedCoins];
  };

  beforeAll(async () => {
    vi.spyOn(S3Svc, "uploadVoice").mockImplementation(
      async (userId) => `https://test.local/voice/${userId}/${run}.m4a`,
    );
    vi.spyOn(S3Svc, "deleteVoice").mockResolvedValue(undefined);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vreq-test-"));
    const file = path.join(dir, "clip.webm");
    execFileSync(FFMPEG_PATH, [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "sine=duration=1",
      "-c:a",
      "libopus",
      file,
    ]);
    clip = fs.readFileSync(file);
    fs.rmSync(dir, { recursive: true, force: true });
  }, 60_000);

  afterAll(async () => {
    const ids = people.map((u) => u.id);
    await prisma.conversation.deleteMany({
      where: { OR: [{ userAId: { in: ids } }, { userBId: { in: ids } }] },
    });
    await prisma.post.deleteMany({ where: { authorId: { in: ids } } });
    await prisma.block.deleteMany({ where: { blockerId: { in: ids } } });
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
    vi.restoreAllMocks();
  }, 60_000);

  const startChat = (from: Person, to: Person) =>
    request(app)
      .post("/api/v1/conversations")
      .set("Authorization", auth(from))
      .send({ otherUserId: to.id });
  const card = (viewer: Person, of: Person) =>
    request(app)
      .get(`/api/v1/users/${of.id}/voice-card`)
      .set("Authorization", auth(viewer));

  it("sends free, and accept moves no Tokens and opens the chat", async () => {
    const ana = await makeUser("ana", 40, 30);
    const ben = await makeUser("ben");
    const none = await startChat(ana, ben);
    expect(none.status).toBe(403);
    expect(none.body.code).toBe("VOICE_REQUEST_REQUIRED");
    expect((await card(ana, ben)).body.data).toMatchObject({
      canRequest: true,
      conversationId: null,
    });

    const sent = await send(ana, ben);
    expect(sent.body.data).toMatchObject({ heldTokens: 0, status: "pending" });
    expect(await tokens(ana)).toEqual([40, 30]);
    expect((await card(ana, ben)).body.data).toMatchObject({
      canRequest: false,
      price: 0,
    });

    const inbox = await request(app)
      .get("/api/v1/voice-requests?box=in")
      .set("Authorization", auth(ben));
    expect(inbox.body.data[0]).toMatchObject({
      from: { name: "ana" },
      hello: { waveform: [0.2, 0.8], transcript: null },
    });

    const outbox = await request(app)
      .get("/api/v1/voice-requests?box=out")
      .set("Authorization", auth(ana));
    expect(outbox.body.data).toHaveLength(1);
    expect(outbox.body.data[0]).toMatchObject({
      id: sent.body.data.id,
      toId: ben.id,
      status: "pending",
      to: { id: ben.id, name: "ben" },
    });
    expect(Date.parse(outbox.body.data[0].expiresAt)).toBeGreaterThan(
      Date.now(),
    );
    // Only my own requests are in my list.
    const benOut = await request(app)
      .get("/api/v1/voice-requests?box=out")
      .set("Authorization", auth(ben));
    expect(benOut.body.data).toEqual([]);

    const id = sent.body.data.id;
    expect((await answer(ana, id, "accept")).status).toBe(404);
    const accepted = await answer(ben, id, "accept");
    const { conversationId } = accepted.body.data;
    expect(await prisma.message.count({ where: { conversationId } })).toBe(1);
    // The hello is the first note, with its length and bars.
    const first = await prisma.message.findFirstOrThrow({
      where: { conversationId },
    });
    expect(first.voiceWaveform).toEqual([0.2, 0.8]);
    expect(first.voiceDurationMs).toBeGreaterThan(0);
    expect((await answer(ben, id, "decline")).status).toBe(409);
    expect(await tokens(ana)).toEqual([40, 30]);
    expect((await card(ana, ben)).body.data.conversationId).toBe(
      conversationId,
    );
    expect((await startChat(ana, ben)).body.data.id).toBe(conversationId);

    const list = await request(app)
      .get("/api/v1/conversations")
      .set("Authorization", auth(ben));
    expect(list.body.data[0]).toMatchObject({
      id: conversationId,
      openedByVoiceRequest: true,
    });
  });

  it("moves no Tokens on decline, expiry and block", async () => {
    const cy = await makeUser("cy", 40, 30);
    const dee = await makeUser("dee");

    const first = await send(cy, dee);
    await answer(dee, first.body.data.id, "decline");
    expect((await answer(dee, first.body.data.id, "decline")).status).toBe(409);
    expect(await tokens(cy)).toEqual([40, 30]);

    const second = await send(cy, dee);
    const later = new Date(Date.now() + 49 * 60 * 60 * 1000);
    await VoiceRequestService.sweep(later);
    await VoiceRequestService.sweep(later);
    expect(await tokens(cy)).toEqual([40, 30]);
    expect((await answer(dee, second.body.data.id, "accept")).status).toBe(409);

    await send(cy, dee);
    await BlockService.blockUser(dee.id, cy.id);
    expect(await tokens(cy)).toEqual([40, 30]);
    expect((await send(cy, dee)).body.code).toBe("VOICE_REQUESTS_CLOSED");
  });

  it("takes a request with no Tokens, and refuses when closed, twice over and past ten a day", async () => {
    const eve = await makeUser("eve");
    const fay = await makeUser("fay");
    expect((await send(eve, fay)).status).toBe(200);
    expect(await tokens(eve)).toEqual([0, 0]);
    await prisma.voiceRequest.deleteMany({ where: { fromId: eve.id } });

    await request(app)
      .put("/api/v1/users/me/voice-request-settings")
      .set("Authorization", auth(fay))
      .send({ acceptsFrom: "following" });
    const gil = await makeUser("gil", 600);
    expect((await send(gil, fay)).body.code).toBe("VOICE_REQUESTS_CLOSED");
    await prisma.follow.create({
      data: { followerId: fay.id, followingId: gil.id },
    });
    expect((await send(gil, fay)).status).toBe(200);
    expect((await send(gil, fay)).body.code).toBe("VOICE_REQUEST_PENDING");

    const foxer = await makeUser("foxer", 0, 0, ["venueFoxer"]);
    expect((await send(gil, foxer)).body.code).toBe("VOICE_REQUESTS_CLOSED");

    await prisma.voiceRequest.createMany({
      data: Array.from({ length: 9 }, () => ({
        fromId: gil.id,
        toId: foxer.id,
        status: "expired" as const,
        helloUrl: "https://test.local/old.m4a",
        helloDurationMs: 1000,
        holdBought: 0,
        holdEarned: 50,
        expiresAt: new Date(),
      })),
    });
    const hal = await makeUser("hal");
    expect((await send(gil, hal)).body.code).toBe("RATE_LIMITED");
  });

  it("opens a typed chat with a Foxer at once", async () => {
    const mo = await makeUser("mo");
    const pia = await makeUser("pia", 0, 0, ["venueFoxer"]);
    const chat = await startChat(mo, pia);
    expect(chat.status).toBe(200);
    expect(chat.body.data).toMatchObject({ status: "accepted" });
    const typed = await request(app)
      .post(`/api/v1/conversations/${chat.body.data.id}/messages`)
      .set("Authorization", auth(mo))
      .send({ content: "hi" });
    expect(typed.status).toBe(200);
  });

  it("still refunds when the recipient's account is deleted", async () => {
    const kim = await makeUser("kim", 0, 50);
    const lee = await makeUser("lee");
    await send(kim, lee);
    await prisma.user.delete({ where: { id: lee.id } });
    await VoiceRequestService.sweep(new Date(Date.now() + 49 * 60 * 60 * 1000));
    expect(await tokens(kim)).toEqual([0, 50]);
  });

  it("takes a voice comment and counts it apart from text", async () => {
    const ivy = await makeUser("ivy");
    const jo = await makeUser("jo");
    const post = await prisma.post.create({
      data: {
        authorId: ivy.id,
        content: "Hi",
        type: "citizen_experience",
        tab: "community",
      },
    });
    const spoken = await request(app)
      .post(`/api/v1/feed/${post.id}/comments/voice`)
      .set("Authorization", auth(jo))
      .field("waveform", "[0.5]")
      .attach("file", clip, "c.webm");
    expect(spoken.status).toBe(201);
    await request(app)
      .post(`/api/v1/feed/${post.id}/comments`)
      .set("Authorization", auth(jo))
      .send({ content: "typed" });
    await prisma.commentLike.create({
      data: { commentId: spoken.body.data.id, userId: ivy.id },
    });

    const res = await request(app).get(`/api/v1/feed/${post.id}/comments`);
    expect(res.body.counts).toEqual({ all: 2, voice: 1, text: 1 });
    expect(res.body.data[0]).toMatchObject({
      likedByCreator: true,
      pinned: false,
      voice: { waveform: [0.5], transcript: null },
    });
    expect(res.body.data[1].voice).toBeNull();
    expect(
      (
        await request(app)
          .patch(`/api/v1/feed/${post.id}/comments/${spoken.body.data.id}`)
          .set("Authorization", auth(jo))
          .send({ content: "changed" })
      ).status,
    ).toBe(400);
  });
});
