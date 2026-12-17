import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import request from "supertest";
import type { RoleType, SystemRole } from "@prisma/client";
import app from "../src/app";
import { createTestToken } from "./setup";
import { prisma } from "../src/utils/prisma";
import ConversationRepository from "../src/modules/conversations/conversation.repository";
import { FFMPEG_PATH } from "../src/config";
import S3Svc from "../src/modules/s3/s3.service";

/**
 * Private chats between two citizens are voice only (api#657); a chat with a
 * Foxer, a Partner or an admin is typed, as before.
 */
describe("private chats between citizens (HTTP)", () => {
  const run = Math.random().toString(36).slice(2, 8);
  type Person = { id: string; email: string; systemRole: SystemRole };
  let ana: Person, ben: Person, foxer: Person, partner: Person, admin: Person;

  const makeUser = (
    name: string,
    roleType: RoleType[] = [],
    systemRole: SystemRole = "user",
  ) =>
    prisma.user.create({
      data: {
        email: `voice_${name}_${run}@test.com`,
        password: "pw",
        name,
        isEmailVerified: true,
        roleType,
        systemRole,
      },
      select: { id: true, email: true, systemRole: true },
    });
  const auth = (u: Person) =>
    `Bearer ${createTestToken(u.id, u.email, [], u.systemRole)}`;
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
  const type = (u: Person, id: string, body: Record<string, unknown>) =>
    request(app)
      .post(`/api/v1/conversations/${id}/messages`)
      .set("Authorization", auth(u))
      .send(body);
  const speak = (u: Person, id: string, clip: Buffer) =>
    request(app)
      .post(`/api/v1/conversations/${id}/voice`)
      .set("Authorization", auth(u))
      .attach("file", clip, "clip.webm");
  const list = async (u: Person, id: string) => {
    const res = await request(app)
      .get("/api/v1/conversations")
      .set("Authorization", auth(u));
    return res.body.data.find((c: { id: string }) => c.id === id);
  };

  let clip: Buffer;
  const hasFfmpeg = spawnSync(FFMPEG_PATH, ["-version"]).status === 0;

  beforeAll(async () => {
    vi.spyOn(S3Svc, "uploadVoice").mockImplementation(
      async (userId) => `https://test.local/voice/${userId}/${run}.m4a`,
    );
    ana = await makeUser("ana");
    ben = await makeUser("ben");
    foxer = await makeUser("foxer", ["venueFoxer"]);
    partner = await makeUser("partner", ["providerFoxer", "investor"]);
    admin = await makeUser("admin", [], "admin");
    if (hasFfmpeg) {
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
    }
  }, 60_000);

  afterAll(async () => {
    const ids = [ana, ben, foxer, partner, admin].map((u) => u.id);
    await prisma.conversation.deleteMany({
      where: { OR: [{ userAId: { in: ids } }, { userBId: { in: ids } }] },
    });
    await prisma.post.deleteMany({ where: { authorId: { in: ids } } });
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
    vi.restoreAllMocks();
  }, 60_000);

  it("refuses typing, photos and captions between two citizens", async () => {
    const id = await start(ana, ben);
    for (const body of [
      { content: "hi" },
      { content: "", attachmentUrls: ["https://test.local/a.jpg"] },
      { content: "look", sharedPostId: "anything" },
    ]) {
      const res = await type(ana, id, body);
      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({
        code: "VOICE_ONLY",
        message: "Chats between citizens take voice messages only.",
      });
    }
    expect(await prisma.message.count({ where: { conversationId: id } })).toBe(
      0,
    );
  });

  it("still takes a post shared on its own", async () => {
    const post = await prisma.post.create({
      data: {
        authorId: foxer.id,
        content: "Rooftop on Saturday",
        type: "citizen_experience",
        tab: "community",
      },
    });
    const res = await type(ana, await start(ana, ben), {
      content: "",
      sharedPostId: post.id,
    });
    expect(res.status).toBe(200);
  });

  it.runIf(hasFfmpeg)("takes a voice message from either citizen", async () => {
    const id = await start(ana, ben);
    const sent = await speak(ana, id, clip);
    expect(sent.status).toBe(200);
    expect(sent.body.data.attachmentUrls).toEqual([
      expect.stringMatching(/\.m4a$/),
    ]);
    // Replying by voice accepts the request, as a typed reply did.
    expect((await speak(ben, id, clip)).status).toBe(200);
    expect(await list(ben, id)).toMatchObject({
      voiceOnly: true,
      status: "accepted",
      lastMessage: { isVoice: true },
    });
  });

  it.runIf(hasFfmpeg)(
    "keeps the length and the bars with a voice message",
    async () => {
      const id = await start(ana, ben);
      const sent = await request(app)
        .post(`/api/v1/conversations/${id}/voice`)
        .set("Authorization", auth(ana))
        .field("waveform", "[0.1,0.9,2,-1]")
        .attach("file", clip, "clip.webm");
      expect(sent.status).toBe(200);
      expect(sent.body.data.voiceWaveform).toEqual([0.1, 0.9, 1, 0]);
      expect(sent.body.data.voiceDurationMs).toBeGreaterThan(800);
      expect(sent.body.data.voiceDurationMs).toBeLessThan(1500);

      // No bars sent: still saved, with the length measured here.
      const plain = await speak(ben, id, clip);
      expect(plain.body.data.voiceWaveform).toEqual([]);
      expect(plain.body.data.voiceDurationMs).toBeGreaterThan(0);
    },
  );

  it("keeps an old typed message readable but not editable", async () => {
    const id = await start(ana, ben);
    const old = await prisma.message.create({
      data: { conversationId: id, senderId: ana.id, content: "from before" },
    });
    const read = await request(app)
      .get(`/api/v1/conversations/${id}/messages`)
      .set("Authorization", auth(ben));
    expect(read.body.data.map((m: { content: string }) => m.content)).toContain(
      "from before",
    );

    const edit = await request(app)
      .patch(`/api/v1/conversations/${id}/messages/${old.id}`)
      .set("Authorization", auth(ana))
      .send({ content: "reworded" });
    expect(edit.status).toBe(403);
    expect(edit.body.code).toBe("VOICE_ONLY");
  });

  it("stays typed when either side is a Foxer, a Partner or an admin", async () => {
    for (const other of [foxer, partner, admin]) {
      const id = await start(ana, other);
      expect((await type(ana, id, { content: "hello" })).status).toBe(200);
      expect((await type(other, id, { content: "hi" })).status).toBe(200);
      const row = await list(ana, id);
      expect(row.voiceOnly).toBe(false);
      expect(row.otherUser).not.toHaveProperty("systemRole");
    }
    const refused = await speak(ana, await start(ana, foxer), Buffer.from("x"));
    expect(refused.status).toBe(400);
    expect(refused.body.message).toBe("This chat doesn't take voice messages");
  });
});
