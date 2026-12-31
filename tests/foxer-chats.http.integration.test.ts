import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import type { SystemRole } from "@prisma/client";
import app from "../src/app";
import { createTestToken } from "./setup";
import { prisma } from "../src/utils/prisma";
import FoxerChatSvc, {
  MAX_OPEN_FOXER_CHATS,
} from "../src/modules/foxer-chat/foxer-chat.service";

/**
 * Foxers-only side chats of an event: started by any of the event's Foxers,
 * for its Foxers only, typed, run by whoever started it and the organizer,
 * closed once the event is over. Real database.
 */
describe("Foxers-only side chats (HTTP)", () => {
  const run = Math.random().toString(36).slice(2, 8);
  type Person = { id: string; email: string; systemRole: SystemRole };
  let host: Person, ana: Person, ben: Person, cy: Person, outsider: Person;
  let eventId = "";
  let otherEventId = "";
  let chatId = "";
  const HOUR = 3_600_000;
  const people = () => [host, ana, ben, cy, outsider].map((p) => p.id);

  const makeUser = (name: string) =>
    prisma.user.create({
      data: {
        email: `side_${name}_${run}@test.com`,
        password: "pw",
        name,
        isEmailVerified: true,
      },
      select: { id: true, email: true, systemRole: true },
    });
  const auth = (u: Person) =>
    `Bearer ${createTestToken(u.id, u.email, [], u.systemRole)}`;
  const api = (
    method: "get" | "post" | "patch" | "delete",
    path: string,
    u: Person,
  ) => request(app)[method](`/api/v1${path}`).set("Authorization", auth(u));
  const makeEvent = (name: string) =>
    prisma.event.create({
      data: {
        clientId: host.id,
        organizerId: host.id,
        name,
        description: "d",
        eventCategory: "other",
        startAt: new Date(Date.now() + 48 * HOUR),
        endAt: new Date(Date.now() + 54 * HOUR),
        guestCount: 5,
        totalAmount: 100,
        requestStatus: "approved",
      },
      select: { id: true },
    });
  const appoint = (u: Person, event: string) =>
    prisma.appointment.create({
      data: {
        kind: "organizer",
        status: "active",
        eventId: event,
        userId: u.id,
        appointedById: host.id,
        permissions: [],
      },
    });
  const roles = async () =>
    Object.fromEntries(
      (
        await prisma.conversationParticipant.findMany({
          where: { conversationId: chatId },
        })
      ).map((p) => [p.userId, p.role]),
    );

  beforeAll(async () => {
    host = await makeUser("host");
    ana = await makeUser("ana");
    ben = await makeUser("ben");
    cy = await makeUser("cy");
    outsider = await makeUser("outsider");
    eventId = (await makeEvent(`Gig ${run}`)).id;
    otherEventId = (await makeEvent(`Other ${run}`)).id;
    for (const u of [ana, ben, cy]) await appoint(u, eventId);
    await appoint(ana, otherEventId);
  });

  afterAll(async () => {
    await prisma.conversation.deleteMany({
      where: { foxerEventId: { in: [eventId, otherEventId] } },
    });
    await prisma.appointment.deleteMany({
      where: { eventId: { in: [eventId, otherEventId] } },
    });
    await prisma.event.deleteMany({
      where: { id: { in: [eventId, otherEventId] } },
    });
    await prisma.block.deleteMany({ where: { blockerId: { in: people() } } });
    await prisma.user.deleteMany({ where: { id: { in: people() } } });
  });

  it("lists the event's Foxers for its Foxers, organizer first", async () => {
    const res = await api("get", `/events/${eventId}/foxers`, ana);
    expect(res.status).toBe(200);
    const list = res.body.data as { id: string; kinds: string[] }[];
    expect(list[0]).toMatchObject({ id: host.id, kinds: ["organizer"] });
    expect(list.map((p) => p.id).sort()).toEqual(
      [host.id, ana.id, ben.id, cy.id].sort(),
    );
    expect(
      (await api("get", `/events/${eventId}/foxers`, outsider)).status,
    ).toBe(403);
  });

  it("lets a Foxer start one, owned by them, with the organizer as admin", async () => {
    const res = await api("post", `/events/${eventId}/foxer-chats`, ana).send({
      name: "Load-in crew",
      memberIds: [ben.id],
    });
    expect(res.status).toBe(200);
    chatId = res.body.data.id;
    expect(res.body.data).toMatchObject({
      isGroup: true,
      name: "Load-in crew",
      myRole: "owner",
      closed: false,
      voiceOnly: false,
      foxerEvent: { id: eventId, name: `Gig ${run}` },
    });
    expect(await roles()).toEqual({
      [ana.id]: "owner",
      [host.id]: "admin",
      [ben.id]: "member",
    });
  });

  it("refuses anyone who isn't one of the event's Foxers", async () => {
    const asOutsider = await api(
      "post",
      `/events/${eventId}/foxer-chats`,
      outsider,
    ).send({
      name: "Nope",
      memberIds: [ana.id],
    });
    expect(asOutsider.status).toBe(403);
    const withOutsider = await api(
      "post",
      `/events/${eventId}/foxer-chats`,
      ana,
    ).send({
      name: "Nope",
      memberIds: [ben.id, outsider.id],
    });
    expect(withOutsider.status).toBe(403);
    expect(withOutsider.body.code).toBe("FOXER_CHAT_MEMBERS");
  });

  it("takes typed messages from its members", async () => {
    const res = await api(
      "post",
      `/conversations/${chatId}/messages`,
      ben,
    ).send({
      content: "Doors at 6",
    });
    expect(res.status).toBe(200);
    const edited = await api(
      "patch",
      `/conversations/${chatId}/messages/${res.body.data.id}`,
      ben,
    ).send({ content: "Doors at 7" });
    expect(edited.status).toBe(200);
  });

  it("isn't read-only for an organizer's team member with no Foxer role", async () => {
    const res = await api("get", "/conversations", ben);
    expect(res.status).toBe(200);
    const chat = res.body.data.find((c: { id: string }) => c.id === chatId);
    expect(chat).toBeDefined();
    expect(chat.readOnly).toBeUndefined();
  });

  it("lists the chat for its members", async () => {
    const res = await api("get", `/events/${eventId}/foxer-chats`, ben);
    expect(res.status).toBe(200);
    expect(res.body.data.map((c: { id: string }) => c.id)).toContain(chatId);
  });

  it("lets only its owner and admins add, and only the event's Foxers", async () => {
    const byMember = await api(
      "post",
      `/conversations/${chatId}/participants`,
      ben,
    ).send({
      userIds: [cy.id],
    });
    expect(byMember.status).toBe(403);
    const outsiderAdded = await api(
      "post",
      `/conversations/${chatId}/participants`,
      ana,
    ).send({
      userIds: [outsider.id],
    });
    expect(outsiderAdded.status).toBe(403);
    const ok = await api(
      "post",
      `/conversations/${chatId}/participants`,
      ana,
    ).send({
      userIds: [cy.id],
    });
    expect(ok.status).toBe(200);
    expect((await roles())[cy.id]).toBe("member");
  });

  it("lets its owner and admins take people out, but never its owner", async () => {
    expect(
      (
        await api(
          "delete",
          `/conversations/${chatId}/participants/${cy.id}`,
          ben,
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await api(
          "delete",
          `/conversations/${chatId}/participants/${ana.id}`,
          host,
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await api(
          "delete",
          `/conversations/${chatId}/participants/${cy.id}`,
          host,
        )
      ).status,
    ).toBe(200);
    expect((await roles())[cy.id]).toBeUndefined();
  });

  it("lets only its owner and admins rename it", async () => {
    expect(
      (
        await api("patch", `/conversations/${chatId}/name`, ben).send({
          name: "x",
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await api("patch", `/conversations/${chatId}/name`, host).send({
          name: "Crew",
        })
      ).status,
    ).toBe(200);
  });

  it("takes out whoever leaves the event's team, on the sweep", async () => {
    await prisma.appointment.updateMany({
      where: { eventId, userId: ben.id },
      data: { status: "ended" },
    });
    await FoxerChatSvc.sweep();
    expect((await roles())[ben.id]).toBeUndefined();
  });

  it("caps the open side chats of an event", async () => {
    for (let i = 0; i < MAX_OPEN_FOXER_CHATS; i++) {
      const res = await api(
        "post",
        `/events/${otherEventId}/foxer-chats`,
        host,
      ).send({
        name: `Chat ${i}`,
        memberIds: [ana.id],
      });
      expect(res.status).toBe(200);
    }
    const over = await api(
      "post",
      `/events/${otherEventId}/foxer-chats`,
      host,
    ).send({
      name: "One too many",
      memberIds: [ana.id],
    });
    expect(over.status).toBe(400);
    expect(over.body.code).toBe("FOXER_CHATS_LIMIT");
  });

  it("closes once the event is over, and then takes no messages", async () => {
    await prisma.event.update({
      where: { id: eventId },
      data: { endAt: new Date(Date.now() - HOUR) },
    });
    await FoxerChatSvc.sweep();
    const chat = await prisma.conversation.findUnique({
      where: { id: chatId },
    });
    expect(chat?.closedAt).not.toBeNull();
    const send = await api(
      "post",
      `/conversations/${chatId}/messages`,
      ana,
    ).send({
      content: "Still there?",
    });
    expect(send.status).toBe(403);
    expect(send.body.message).toMatch(/read-only/);
    const rename = await api(
      "patch",
      `/conversations/${chatId}/name`,
      ana,
    ).send({ name: "y" });
    expect(rename.status).toBe(403);
    const fresh = await api("post", `/events/${eventId}/foxer-chats`, ana).send(
      {
        name: "Late",
        memberIds: [host.id],
      },
    );
    expect(fresh.status).toBe(400);
    expect(fresh.body.code).toBe("EVENT_OVER");
  });
});
