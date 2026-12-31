import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import request from "supertest";
import type { SystemRole } from "@prisma/client";
import app from "../src/app";
import { createTestToken } from "./setup";
import { prisma } from "../src/utils/prisma";
import EventChatSvc from "../src/modules/event-chat/event-chat.service";

/**
 * An event's group chat is run by its Foxers (api#888): the organizer owns
 * it, the team and suppliers are admins. They type and keep order; citizens
 * send voice messages.
 */
describe("event group chat run by its Foxers (HTTP)", () => {
  const run = Math.random().toString(36).slice(2, 8);
  type Person = { id: string; email: string; systemRole: SystemRole };
  let org: Person, team: Person, dj: Person, helper: Person;
  let booker: Person, ana: Person;
  let eventId: string, bookingId: string, serviceId: string;
  let djLineId: string, chatId: string;
  const DAY = 86_400_000;
  const startAt = new Date(Date.now() + 10 * DAY);
  const endAt = new Date(startAt.getTime() + 6 * 3_600_000);

  const makeUser = (name: string) =>
    prisma.user.create({
      data: {
        email: `chatadm_${name}_${run}@test.com`,
        password: "pw",
        name,
        isEmailVerified: true,
      },
      select: { id: true, email: true, systemRole: true },
    });
  const auth = (u: Person) =>
    `Bearer ${createTestToken(u.id, u.email, [], u.systemRole)}`;
  const api = (u: Person) => ({
    post: (path: string) =>
      request(app)
        .post(`/api/v1/conversations/${chatId}/${path}`)
        .set("Authorization", auth(u)),
    patch: (path: string) =>
      request(app)
        .patch(`/api/v1/conversations/${chatId}/${path}`)
        .set("Authorization", auth(u)),
    del: (path: string) =>
      request(app)
        .delete(`/api/v1/conversations/${chatId}/${path}`)
        .set("Authorization", auth(u)),
  });
  const roles = async () => {
    const chat = await prisma.conversation.findUnique({
      where: { bookingId },
      include: { participants: true },
    });
    return Object.fromEntries(
      (chat?.participants ?? []).map((p) => [p.userId, p.role]),
    );
  };
  const listed = async (u: Person) => {
    const res = await request(app)
      .get("/api/v1/conversations")
      .set("Authorization", auth(u));
    const list = (res.body.data?.conversations ?? res.body.data) as {
      id: string;
    }[];
    return list.find((c) => c.id === chatId) as Record<string, unknown>;
  };
  const say = (from: Person, content: string) =>
    prisma.message.create({
      data: { conversationId: chatId, senderId: from.id, content },
    });

  beforeAll(async () => {
    [org, team, dj, helper, booker, ana] = await Promise.all(
      ["org", "team", "dj", "helper", "booker", "ana"].map(makeUser),
    );
    eventId = (
      await prisma.event.create({
        data: {
          clientId: booker.id,
          organizerId: org.id,
          name: `House party ${run}`,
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
          userId: booker.id,
          guestCount: 5,
          totalAmount: 100,
          status: "confirmed",
          startAt,
          endAt,
        },
      })
    ).id;
    serviceId = (
      await prisma.service.create({
        data: {
          ownerId: dj.id,
          category: "entertainment",
          name: `DJ ${run}`,
          description: "d",
          price: 100,
          billingRate: "hourly",
          status: "available",
        },
      })
    ).id;
    await prisma.appointment.createMany({
      data: [
        {
          kind: "organizer",
          status: "active",
          eventId,
          userId: team.id,
          appointedById: org.id,
        },
        // Checks guests in at the door; not one of those running the chat.
        {
          kind: "check_in_helper",
          status: "active",
          eventId,
          userId: helper.id,
          appointedById: org.id,
        },
      ],
    });
  });

  beforeEach(async () => {
    await prisma.conversation.deleteMany({ where: { bookingId } });
    await prisma.eventChatRemoval.deleteMany({ where: { bookingId } });
    await prisma.bookingAttendee.deleteMany({ where: { bookingId } });
    await prisma.eventServiceTransaction.deleteMany({ where: { eventId } });
    djLineId = (
      await prisma.eventServiceTransaction.create({
        data: {
          eventId,
          bookingId,
          serviceId,
          providerId: dj.id,
          agreedPrice: 100,
          status: "approved",
        },
      })
    ).id;
    await prisma.bookingAttendee.create({
      data: {
        bookingId,
        userId: ana.id,
        firstName: "Ana",
        lastName: "A",
        isDraft: false,
        inviteStatus: "accepted",
      },
    });
    await EventChatSvc.sync(bookingId);
    chatId = (await prisma.conversation.findUnique({ where: { bookingId } }))!
      .id;
  });

  afterAll(async () => {
    const people = [org, team, dj, helper, booker, ana].map((p) => p.id);
    await prisma.conversation.deleteMany({ where: { bookingId } });
    await prisma.conversation.deleteMany({ where: { inboxEventId: eventId } });
    await prisma.eventServiceTransaction.deleteMany({ where: { eventId } });
    await prisma.appointment.deleteMany({ where: { eventId } });
    await prisma.bookingAttendee.deleteMany({ where: { bookingId } });
    await prisma.booking.deleteMany({ where: { eventId } });
    await prisma.event.delete({ where: { id: eventId } });
    await prisma.service.delete({ where: { id: serviceId } });
    await prisma.notification.deleteMany({ where: { userId: { in: people } } });
    await prisma.user.deleteMany({ where: { id: { in: people } } });
  });

  describe("who is in it", () => {
    it("opens with the organizer as owner, team and suppliers as admins, citizens as members", async () => {
      expect(await roles()).toEqual({
        [org.id]: "owner",
        [team.id]: "admin",
        [dj.id]: "admin",
        [booker.id]: "member",
        [ana.id]: "member",
      });
      const chat = await prisma.conversation.findUnique({
        where: { id: chatId },
      });
      expect(chat?.initiatorId).toBe(org.id);
    });

    it("a supplier who withdraws leaves on the next sweep", async () => {
      await prisma.eventServiceTransaction.update({
        where: { id: djLineId },
        data: { status: "cancelled" },
      });
      await EventChatSvc.sweep();
      expect((await roles())[dj.id]).toBeUndefined();
      expect((await roles())[org.id]).toBe("owner");
    });

    it("tells each person their own role, and voice only to citizens", async () => {
      const mine = await listed(booker);
      expect(mine).toMatchObject({
        myRole: "member",
        voiceOnly: true,
        adminsOnly: false,
      });
      const djs = await listed(dj);
      expect(djs).toMatchObject({ myRole: "admin", voiceOnly: false });
      const people = djs.participants as { id: string; role: string }[];
      expect(people.find((p) => p.id === org.id)?.role).toBe("owner");
      expect(people.find((p) => p.id === ana.id)?.role).toBe("member");
    });
  });

  describe("texting the Foxers", () => {
    it("names its Event, so a citizen can open the Event's inbox", async () => {
      expect(await listed(ana)).toMatchObject({ eventId });
    });

    it("lets a guest who came on an invite text the Event's team", async () => {
      const opened = await request(app)
        .post("/api/v1/conversations/inbox")
        .set("Authorization", auth(ana))
        .send({ eventId });
      expect(opened.status).toBe(200);
      const inboxId = opened.body.data.id as string;

      const text = await request(app)
        .post(`/api/v1/conversations/${inboxId}/messages`)
        .set("Authorization", auth(ana))
        .send({ content: "Is there parking?" });
      expect(text.status).toBe(200);

      // The same thread again, not a second one.
      const again = await request(app)
        .post("/api/v1/conversations/inbox")
        .set("Authorization", auth(ana))
        .send({ eventId });
      expect(again.body.data.id).toBe(inboxId);
    });
  });

  describe("sending", () => {
    it("Foxers type; citizens can't", async () => {
      expect(
        (await api(org).post("messages").send({ content: "Doors at 8" }))
          .status,
      ).toBe(200);
      expect(
        (await api(dj).post("messages").send({ content: "Sound check" }))
          .status,
      ).toBe(200);
      const text = await api(ana).post("messages").send({ content: "hi" });
      expect(text.status).toBe(403);
      expect(text.body.message).toBe(
        "This group chat takes voice messages only.",
      );
    });

    it("with only admins sending, a citizen's voice is refused too", async () => {
      expect(
        (await api(ana).patch("admins-only").send({ on: true })).status,
      ).toBe(403);
      const on = await api(org).patch("admins-only").send({ on: true });
      expect(on.status).toBe(200);
      expect(on.body.data).toEqual({ adminsOnly: true });
      expect(await listed(ana)).toMatchObject({ adminsOnly: true });

      // Refused before the clip is even read.
      const voice = await api(ana)
        .post("voice")
        .attach("file", Buffer.from("not audio"), "clip.m4a");
      expect(voice.status).toBe(403);
      expect(voice.body.message).toBe(
        "Only the event's Foxers can send right now.",
      );
      expect(
        (await api(team).post("messages").send({ content: "Quiet please" }))
          .status,
      ).toBe(200);
      const notice = await prisma.message.findFirst({
        where: { conversationId: chatId, type: "system" },
      });
      expect(notice?.content).toBe("Only the event's Foxers can send messages");

      await api(org).patch("admins-only").send({ on: false });
      const again = await api(ana)
        .post("voice")
        .attach("file", Buffer.from("not audio"), "clip.m4a");
      // Past the gate: now it is only the clip that is wrong.
      expect(again.status).toBe(400);
    });
  });

  describe("keeping order", () => {
    it("only Foxers pin", async () => {
      const msg = await say(org, "Dress code: white");
      const path = `messages/${msg.id}/pin`;
      expect((await api(ana).patch(path).send({ pinned: true })).status).toBe(
        403,
      );
      expect((await api(dj).patch(path).send({ pinned: true })).status).toBe(
        200,
      );
    });

    it("Foxers delete anyone's message; citizens only their own", async () => {
      const fromOrg = await say(org, "Doors at 8");
      const fromAna = await say(ana, "voice");
      expect((await api(ana).del(`messages/${fromOrg.id}`)).status).toBe(403);
      expect((await api(team).del(`messages/${fromAna.id}`)).status).toBe(200);
      expect(
        await prisma.message.findUnique({ where: { id: fromAna.id } }),
      ).toBeNull();
    });

    it("a Foxer takes a citizen out, and the sweep doesn't put them back", async () => {
      expect((await api(booker).del(`participants/${ana.id}`)).status).toBe(
        403,
      );
      expect((await api(org).del(`participants/${team.id}`)).status).toBe(400);
      expect((await api(org).del(`participants/${booker.id}`)).status).toBe(
        400,
      );

      expect((await api(dj).del(`participants/${ana.id}`)).status).toBe(200);
      expect((await roles())[ana.id]).toBeUndefined();
      await EventChatSvc.sweep();
      expect((await roles())[ana.id]).toBeUndefined();
      // Still going to the event.
      const guest = await prisma.bookingAttendee.findFirst({
        where: { bookingId, userId: ana.id },
      });
      expect(guest?.inviteStatus).toBe("accepted");
    });
  });
});
