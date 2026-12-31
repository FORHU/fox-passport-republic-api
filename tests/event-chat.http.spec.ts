import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  vi,
} from "vitest";
import request from "supertest";
import type { SystemRole } from "@prisma/client";
import app from "../src/app";
import { createTestToken } from "./setup";
import { prisma } from "../src/utils/prisma";
import { FFMPEG_PATH } from "../src/config";
import S3Svc from "../src/modules/s3/s3.service";
import EventChatSvc from "../src/modules/event-chat/event-chat.service";
import PaymentSvc from "../src/modules/payment/payment.service";

// Confirming a booking emails the booker; nothing to send from a test.
vi.mock("../src/utils/emails/confirmation", () => ({
  sendBookingConfirmationEmail: vi.fn(async () => true),
}));

/**
 * The group chat of an event (api#645): there from the moment the event is
 * booked (api#877), follows the guest list, voice messages only, gone when
 * the event is over.
 */
describe("event group chat (HTTP)", () => {
  const run = Math.random().toString(36).slice(2, 8);
  type Person = { id: string; email: string; systemRole: SystemRole };
  let host: Person, ana: Person, ben: Person, outsider: Person;
  let eventId: string, bookingId: string;
  const DAY = 86_400_000;
  const startAt = new Date(Date.now() + 10 * DAY);
  const endAt = new Date(startAt.getTime() + 6 * 3_600_000);

  const makeUser = (name: string) =>
    prisma.user.create({
      data: {
        email: `chat_${name}_${run}@test.com`,
        password: "pw",
        name,
        isEmailVerified: true,
      },
      select: { id: true, email: true, systemRole: true },
    });
  const auth = (u: Person) =>
    `Bearer ${createTestToken(u.id, u.email, [], u.systemRole)}`;
  const join = (u: Person) =>
    request(app)
      .post(`/api/v1/bookings/public/${bookingId}/join`)
      .set("Authorization", auth(u));
  const leave = (u: Person) =>
    request(app)
      .delete(`/api/v1/bookings/public/${bookingId}/join`)
      .set("Authorization", auth(u));
  const openChat = (u: Person) =>
    request(app)
      .get(`/api/v1/bookings/${bookingId}/chat`)
      .set("Authorization", auth(u));
  const chat = () =>
    prisma.conversation.findUnique({
      where: { bookingId },
      include: { participants: true },
    });
  const members = async () =>
    (await chat())?.participants.map((p) => p.userId).sort() ?? [];
  const ids = (...people: Person[]) => people.map((p) => p.id).sort();

  beforeAll(async () => {
    process.env.PUBLIC_EVENTS = "true";
    host = await makeUser("host");
    ana = await makeUser("ana");
    ben = await makeUser("ben");
    outsider = await makeUser("outsider");
    eventId = (
      await prisma.event.create({
        data: {
          clientId: host.id,
          organizerId: host.id,
          name: `Chat night ${run}`,
          description: "d",
          eventCategory: "other",
          startAt,
          endAt,
          guestCount: 5,
          totalAmount: 100,
          requestStatus: "approved",
        },
      })
    ).id;
    bookingId = (
      await prisma.booking.create({
        data: {
          eventId,
          userId: host.id,
          guestCount: 5,
          totalAmount: 100,
          status: "confirmed",
          startAt,
          endAt,
        },
      })
    ).id;
  });

  beforeEach(async () => {
    const people = [host.id, ana.id, ben.id, outsider.id];
    await prisma.conversation.deleteMany({ where: { bookingId } });
    await prisma.block.deleteMany({ where: { blockerId: { in: people } } });
    await prisma.notification.deleteMany({
      where: { userId: { in: people } },
    });
    await prisma.bookingAttendee.deleteMany({ where: { bookingId } });
    await prisma.booking.update({
      where: { id: bookingId },
      data: { status: "confirmed", startAt, endAt },
    });
    await prisma.bookingPublicListing.upsert({
      where: { bookingId },
      create: {
        bookingId,
        name: `Open night ${run}`,
        description: "Come along",
        openSpots: 3,
        agreedAt: new Date(),
      },
      update: { openSpots: 3 },
    });
  });

  afterAll(async () => {
    delete process.env.PUBLIC_EVENTS;
    await prisma.bookingPublicListing.deleteMany({ where: { bookingId } });
    await prisma.bookingAttendee.deleteMany({ where: { bookingId } });
    await prisma.booking.deleteMany({ where: { eventId } });
    await prisma.event.delete({ where: { id: eventId } });
    await prisma.user.deleteMany({
      where: { id: { in: [host.id, ana.id, ben.id, outsider.id] } },
    });
  });

  describe("members", () => {
    it("the first to join makes the chat, named after the event, with the host", async () => {
      expect(await chat()).toBeNull();
      expect((await join(ana)).status).toBe(201);

      const made = await chat();
      expect(made?.name).toBe(`Open night ${run}`);
      expect(made?.isGroup).toBe(true);
      expect(await members()).toEqual(ids(host, ana));

      await join(ben);
      expect(await members()).toEqual(ids(host, ana, ben));
      expect((await chat())?.id).toBe(made?.id);
    });

    it("two joining at once make one chat", async () => {
      await Promise.all([join(ana), join(ben)]);
      await EventChatSvc.sync(bookingId);
      expect(await prisma.conversation.count({ where: { bookingId } })).toBe(1);
      expect(await members()).toEqual(ids(host, ana, ben));
    });

    it("someone who leaves no longer sees it", async () => {
      await join(ana);
      await join(ben);
      await leave(ana);
      expect(await members()).toEqual(ids(host, ben));
      expect((await openChat(ana)).status).toBe(404);
    });

    it("an invited guest is in it once they accept, not before", async () => {
      const guest = await prisma.bookingAttendee.create({
        data: {
          bookingId,
          userId: ana.id,
          firstName: "Ana",
          lastName: "A",
          isDraft: false,
          inviteStatus: "pending",
        },
      });
      await EventChatSvc.sync(bookingId);
      // Booked, the chat is there with the host; not with someone who has
      // not answered yet.
      expect(await members()).toEqual(ids(host));

      await prisma.bookingAttendee.update({
        where: { id: guest.id },
        data: { inviteStatus: "accepted" },
      });
      await EventChatSvc.sweep();
      expect(await members()).toEqual(ids(host, ana));
    });

    it("answers Open group chat only to its members", async () => {
      await join(ana);
      const res = await openChat(ana);
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({ conversationId: (await chat())?.id });
      expect((await openChat(host)).status).toBe(200);
      expect((await openChat(outsider)).status).toBe(404);
    });

    it("tells whoever blocked someone in it, and only them", async () => {
      await prisma.block.create({
        data: { blockerId: ana.id, blockedId: ben.id },
      });
      await join(ana);
      await join(ben);
      await EventChatSvc.sync(bookingId);

      const told = await prisma.notification.findMany({
        where: { type: "BOOKING_CHAT_BLOCKED_MEMBER" },
      });
      expect(told.map((n) => n.userId)).toEqual([ana.id]);
      expect(told[0].message).toContain("ben is also in the group chat");
    });
  });

  describe("from the moment it is booked (api#877)", () => {
    it("a confirmed booking has its chat with the host alone, before anyone joins", async () => {
      await EventChatSvc.sync(bookingId);
      const made = await chat();
      expect(made?.name).toBe(`Open night ${run}`);
      expect(await members()).toEqual(ids(host));
      expect((await openChat(host)).status).toBe(200);

      await join(ana);
      expect((await chat())?.id).toBe(made?.id);
      expect(await members()).toEqual(ids(host, ana));
    });

    it("an unpaid booking has none until it is confirmed, then the sweep makes it", async () => {
      await prisma.booking.update({
        where: { id: bookingId },
        data: { status: "pending" },
      });
      await EventChatSvc.sync(bookingId);
      expect(await chat()).toBeNull();
      expect((await openChat(host)).status).toBe(404);

      await prisma.booking.update({
        where: { id: bookingId },
        data: { status: "confirmed" },
      });
      await EventChatSvc.sweep();
      expect(await members()).toEqual(ids(host));
    });

    it("a free booking has it as soon as it is settled", async () => {
      // Only the badge is left out: it is not this test's, and the rows it
      // writes would outlive the cleanup.
      const badge = vi
        .spyOn(
          PaymentSvc as unknown as {
            awardFirstBookingBadge: () => Promise<void>;
          },
          "awardFirstBookingBadge",
        )
        .mockResolvedValue(undefined);
      const free = await prisma.booking.create({
        data: {
          eventId,
          userId: host.id,
          guestCount: 1,
          totalAmount: 0,
          status: "pending",
          startAt,
          endAt,
        },
      });
      try {
        expect(await PaymentSvc.settleBooking(free.id)).toBe(true);
        const made = await prisma.conversation.findUnique({
          where: { bookingId: free.id },
          include: { participants: true },
        });
        expect(made?.name).toBe(`Chat night ${run}`);
        expect(made?.participants.map((p) => p.userId)).toEqual([host.id]);
      } finally {
        await prisma.booking.delete({ where: { id: free.id } });
        badge.mockRestore();
      }
    });
  });

  describe("when the event is over", () => {
    it("goes when the booking is cancelled", async () => {
      await join(ana);
      await prisma.booking.update({
        where: { id: bookingId },
        data: { status: "cancelled" },
      });
      await EventChatSvc.sweep();
      expect(await chat()).toBeNull();
    });

    it("goes once the event has ended, and stays while it is on", async () => {
      await join(ana);
      await EventChatSvc.sweep(new Date(endAt.getTime() - 1000));
      expect(await chat()).not.toBeNull();
      await EventChatSvc.sweep(new Date(endAt.getTime() + 1000));
      expect(await chat()).toBeNull();
    });
  });

  describe("messages", () => {
    let chatId: string;
    beforeEach(async () => {
      await join(ana);
      chatId = (await chat())!.id;
    });
    const to = (path: string, u: Person) =>
      request(app)
        .post(`/api/v1/conversations/${chatId}/${path}`)
        .set("Authorization", auth(u));

    it("refuses text, and changes to its members or name", async () => {
      const text = await to("messages", ana).send({ content: "hello" });
      expect(text.status).toBe(403);
      expect(text.body.message).toBe(
        "This group chat takes voice messages only.",
      );
      const add = await to("participants", ana).send({
        userIds: [outsider.id],
      });
      expect(add.status).toBe(403);
      const leaveChat = await request(app)
        .delete(`/api/v1/conversations/${chatId}/participants/me`)
        .set("Authorization", auth(ana));
      expect(leaveChat.status).toBe(403);
      expect(await members()).toEqual(ids(host, ana));
    });

    it("refuses a file that isn't a recording", async () => {
      const res = await to("voice", ana).attach(
        "file",
        Buffer.from("#EXTM3U\nfile:///etc/passwd\n"),
        "clip.m4a",
      );
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("VOICE_UNREADABLE");
    });

    const hasFfmpeg = spawnSync(FFMPEG_PATH, ["-version"]).status === 0;

    it.skipIf(!hasFfmpeg)(
      "keeps a recording as an .m4a every phone and browser plays",
      async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chat-spec-"));
        const clip = path.join(dir, "clip.webm");
        execFileSync(FFMPEG_PATH, [
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          "sine=duration=1",
          "-c:a",
          "libopus",
          clip,
        ]);
        const upload = vi
          .spyOn(S3Svc, "uploadVoice")
          .mockResolvedValue("https://cdn.test/voice.m4a");

        const res = await to("voice", ana).attach("file", clip);

        expect(res.status).toBe(200);
        expect(res.body.data.attachmentUrls).toEqual([
          "https://cdn.test/voice.m4a",
        ]);
        const [, audio] = upload.mock.calls[0];
        expect(audio.subarray(4, 8).toString()).toBe("ftyp");
        upload.mockRestore();
        fs.rmSync(dir, { recursive: true, force: true });
      },
      30_000,
    );
  });
});
