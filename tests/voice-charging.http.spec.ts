import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import request from "supertest";
import app from "../src/app";
import { createTestToken } from "./setup";
import { prisma } from "../src/utils/prisma";
import { FFMPEG_PATH } from "../src/config";
import S3Svc from "../src/modules/s3/s3.service";
import VoiceService from "../src/modules/voice/voice.service";
import ConversationRepository from "../src/modules/conversations/conversation.repository";

/**
 * A private chat between two citizens costs the person paying one voice
 * message per recording, whoever sends it (api#658).
 */
const hasFfmpeg = spawnSync(FFMPEG_PATH, ["-version"]).status === 0;

describe.runIf(hasFfmpeg)("paid voice messages (HTTP)", () => {
  const run = Math.random().toString(36).slice(2, 8);
  type Person = { id: string; email: string };
  const people: Person[] = [];
  let clip: Buffer;

  /** A new citizen, or a Foxer, with this many messages left. */
  async function person(messages = 0, roleType: "venueFoxer"[] = []) {
    const user = await prisma.user.create({
      data: {
        email: `paid_${people.length}_${run}@test.com`,
        password: "pw",
        name: `p${people.length}`,
        isEmailVerified: true,
        roleType,
      },
      select: { id: true, email: true },
    });
    people.push(user);
    if (messages) {
      await prisma.voiceBalance.create({
        data: { userId: user.id, remaining: messages },
      });
    }
    return user;
  }
  const auth = (u: Person) => `Bearer ${createTestToken(u.id, u.email, [])}`;
  const start = async (a: Person, b: Person) => {
    const res = await request(app)
      .post("/api/v1/conversations")
      .set("Authorization", auth(a))
      .send({ otherUserId: b.id });
    if (res.body.code !== "VOICE_REQUEST_REQUIRED") {
      return res.body.data.id as string;
    }
    // Two citizens start a chat from a voice request, which these tests skip.
    const [userAId, userBId] = a.id < b.id ? [a.id, b.id] : [b.id, a.id];
    const chat = await ConversationRepository.create({
      userAId,
      userBId,
      initiatorId: a.id,
      status: "pending",
    });
    return chat.id;
  };
  const speak = (u: Person, id: string, key?: string) => {
    const req = request(app)
      .post(`/api/v1/conversations/${id}/voice`)
      .set("Authorization", auth(u));
    if (key) req.set("Idempotency-Key", key);
    return req.attach("file", clip, "clip.webm");
  };
  const payer = (u: Person, id: string, action: string) =>
    request(app)
      .post(`/api/v1/conversations/${id}/voice-payer`)
      .set("Authorization", auth(u))
      .send({ action });
  const voice = async (u: Person, id: string) => {
    const res = await request(app)
      .get("/api/v1/conversations")
      .set("Authorization", auth(u));
    return res.body.data.find((c: { id: string }) => c.id === id).voice;
  };
  const left = async (u: Person) =>
    (
      await request(app)
        .get("/api/v1/voice/balance")
        .set("Authorization", auth(u))
    ).body.data.remaining as number;
  const sent = (conversationId: string) =>
    prisma.message.count({ where: { conversationId } });

  const charging = vi.spyOn(VoiceService, "chargingOn");

  beforeAll(async () => {
    charging.mockResolvedValue(true);
    vi.spyOn(S3Svc, "uploadVoice").mockImplementation(
      async (userId) => `https://test.local/voice/${userId}/${run}.m4a`,
    );
    vi.spyOn(S3Svc, "deleteVoice").mockResolvedValue();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "voice-test-"));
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
      where: {
        OR: [
          { userAId: { in: ids } },
          { userBId: { in: ids } },
          { participants: { some: { userId: { in: ids } } } },
        ],
      },
    });
    await prisma.block.deleteMany({ where: { blockerId: { in: ids } } });
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
    vi.restoreAllMocks();
  }, 60_000);

  it("takes each side's message from whoever started the chat", async () => {
    const [ana, ben] = [await person(5), await person()];
    const id = await start(ana, ben);

    const early = await speak(ben, id);
    expect(early.status).toBe(403);
    expect(early.body.code).toBe("VOICE_WAIT_FOR_PAYER");

    expect((await speak(ana, id)).status).toBe(200);
    expect((await speak(ben, id)).status).toBe(200);
    expect(await left(ana)).toBe(3);
    expect(await left(ben)).toBe(0);
    expect(await voice(ana, id)).toMatchObject({
      payerIsMe: true,
      remaining: 3,
      canSend: true,
    });
    expect(await voice(ben, id)).toMatchObject({
      payerIsMe: false,
      remaining: null,
      canSend: true,
    });
  });

  it("refuses when none are left, until someone takes over", async () => {
    const [ana, ben] = [await person(1), await person(2)];
    const id = await start(ana, ben);
    expect((await speak(ana, id)).status).toBe(200);

    const empty = await speak(ben, id);
    expect(empty.status).toBe(402);
    expect(empty.body.code).toBe("VOICE_EMPTY");
    expect(await sent(id)).toBe(1);
    expect(await voice(ben, id)).toMatchObject({
      canSend: false,
      canTakeOver: true,
    });

    expect((await payer(ben, id, "take")).body.data).toMatchObject({
      payerIsMe: true,
      remaining: 2,
    });
    // The new payer goes first, as the first one did.
    expect((await speak(ana, id)).status).toBe(403);
    expect((await speak(ben, id)).status).toBe(200);
    expect((await speak(ana, id)).status).toBe(200);
    expect(await left(ben)).toBe(0);
  });

  it("lets the payer stop and resume, and the other take over", async () => {
    const [ana, ben] = [await person(5), await person(5)];
    const id = await start(ana, ben);
    await speak(ana, id);

    expect((await payer(ben, id, "stop")).status).toBe(403);
    expect((await payer(ben, id, "take")).status).toBe(409);

    expect((await payer(ana, id, "stop")).status).toBe(200);
    const stopped = await speak(ben, id);
    expect(stopped.body.code).toBe("VOICE_PAYER_STOPPED");
    expect((await speak(ana, id)).status).toBe(403);

    expect((await payer(ana, id, "resume")).status).toBe(200);
    expect((await speak(ben, id)).status).toBe(200);
    expect(await left(ana)).toBe(3);

    await payer(ana, id, "stop");
    expect((await payer(ben, id, "take")).status).toBe(200);
    expect((await speak(ben, id)).status).toBe(200);
    expect(await left(ben)).toBe(4);
    expect(await left(ana)).toBe(3);
  });

  it("never spends the last message twice", async () => {
    const [ana, ben] = [await person(2), await person()];
    const id = await start(ana, ben);
    await speak(ana, id);

    const both = await Promise.all([speak(ana, id), speak(ben, id)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 402]);
    expect(await sent(id)).toBe(2);
    expect(await left(ana)).toBe(0);
  });

  it("counts nothing when the recording is not saved", async () => {
    const [ana, ben] = [await person(3), await person()];
    const id = await start(ana, ben);
    vi.spyOn(ConversationRepository, "createMessage").mockRejectedValueOnce(
      new Error("database down"),
    );

    expect((await speak(ana, id)).status).toBeGreaterThanOrEqual(400);
    expect(await left(ana)).toBe(3);
    expect(await sent(id)).toBe(0);
    expect(S3Svc.deleteVoice).toHaveBeenCalled();
  });

  it("saves and counts a retried send once", async () => {
    const [ana, ben] = [await person(3), await person()];
    const id = await start(ana, ben);

    const first = await speak(ana, id, `retry-${run}`);
    const again = await speak(ana, id, `retry-${run}`);
    expect(again.status).toBe(200);
    expect(again.body.data.id).toBe(first.body.data.id);
    expect(await sent(id)).toBe(1);
    expect(await left(ana)).toBe(2);
  });

  it("returns what a declined request cost", async () => {
    const [ana, ben] = [await person(5), await person()];
    const id = await start(ana, ben);
    await speak(ana, id);
    await speak(ana, id);

    const declines = await Promise.all(
      [1, 2].map(() =>
        request(app)
          .post(`/api/v1/conversations/${id}/decline`)
          .set("Authorization", auth(ben)),
      ),
    );
    expect(declines.map((r) => r.status).sort()).toEqual([200, 404]);
    expect(await left(ana)).toBe(5);
    const history = await prisma.voiceEntry.findMany({
      where: { userId: ana.id },
      orderBy: { createdAt: "asc" },
    });
    expect(history.map((e) => e.delta)).toEqual([-1, -1, 2]);
  });

  it("returns what a blocked request cost, once", async () => {
    const [ana, ben] = [await person(5), await person()];
    const id = await start(ana, ben);
    await speak(ana, id);
    const block = () =>
      request(app)
        .post("/api/v1/blocks")
        .set("Authorization", auth(ben))
        .send({ targetId: ana.id });

    expect((await block()).status).toBe(200);
    expect(await left(ana)).toBe(5);
    await block();
    expect(await left(ana)).toBe(5);
  });

  it("is free in an event's group chat", async () => {
    const [ana, ben] = [await person(), await person()];
    const startAt = new Date(Date.now() + 10 * 86_400_000);
    const when = { startAt, endAt: new Date(startAt.getTime() + 3_600_000) };
    const event = await prisma.event.create({
      data: {
        clientId: ana.id,
        organizerId: ana.id,
        name: `Free night ${run}`,
        description: "d",
        eventCategory: "other",
        guestCount: 2,
        totalAmount: 100,
        requestStatus: "approved",
        ...when,
      },
    });
    const booking = await prisma.booking.create({
      data: {
        eventId: event.id,
        userId: ana.id,
        guestCount: 2,
        totalAmount: 100,
        status: "confirmed",
        ...when,
      },
    });
    const chat = await prisma.conversation.create({
      data: {
        isGroup: true,
        bookingId: booking.id,
        initiatorId: ana.id,
        status: "accepted",
        participants: { create: [{ userId: ana.id }, { userId: ben.id }] },
      },
    });

    expect((await speak(ana, chat.id)).status).toBe(200);
    expect(await voice(ana, chat.id)).toBeUndefined();
    expect(await prisma.voiceEntry.count({ where: { userId: ana.id } })).toBe(
      0,
    );

    await prisma.conversation.delete({ where: { id: chat.id } });
    await prisma.booking.delete({ where: { id: booking.id } });
    await prisma.event.delete({ where: { id: event.id } });
  });

  it("charges nothing while charging is off", async () => {
    charging.mockResolvedValue(false);
    const [ana, ben] = [await person(), await person()];
    const id = await start(ana, ben);

    expect((await speak(ana, id)).status).toBe(200);
    expect((await speak(ben, id)).status).toBe(200);
    expect(await voice(ana, id)).toBeUndefined();
    expect((await payer(ana, id, "stop")).status).toBe(400);
    charging.mockResolvedValue(true);
  });
});
