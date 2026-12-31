import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import { prisma } from "../src/utils/prisma";
import { createTestToken } from "./setup";
import app from "../src/app";

/**
 * A Foxer's first message to a Citizen they have no tie with goes in as a
 * message request; a Citizen who booked from them, or is a guest at their
 * event, gets the chat at once. Real database.
 */

const runId = `msgreq-${Date.now()}`;
const HOUR = 3_600_000;

describe("message requests from Foxers", () => {
  let foxer = "";
  let otherFoxer = "";
  let stranger = "";
  let booker = "";
  let guest = "";
  let gearClient = "";
  let decliner = "";
  let racer = "";
  let eventId = "";
  let serviceId = "";
  const people = () => [
    foxer,
    otherFoxer,
    stranger,
    booker,
    guest,
    gearClient,
    decliner,
    racer,
  ];

  const user = async (tag: string, extra: Record<string, unknown> = {}) =>
    (
      await prisma.user.create({
        data: { email: `${tag}.${runId}@example.com`, name: tag, ...extra },
      })
    ).id;
  const auth = (userId: string) =>
    `Bearer ${createTestToken(userId, `${userId}@example.com`)}`;
  const post = (path: string, as: string, body: object = {}) =>
    request(app)
      .post(`/api/v1/conversations${path}`)
      .set("Authorization", auth(as))
      .send(body);
  const inbox = async (as: string) =>
    (
      await request(app)
        .get("/api/v1/conversations")
        .set("Authorization", auth(as))
    ).body.data as { id: string; isIncomingRequest: boolean }[];

  beforeAll(async () => {
    foxer = await user("foxer", { roleType: ["eventFoxer"] });
    otherFoxer = await user("otherfoxer", { roleType: ["providerFoxer"] });
    [stranger, booker, guest, gearClient, decliner, racer] = await Promise.all(
      ["stranger", "booker", "guest", "gearclient", "decliner", "racer"].map(
        (t) => user(t),
      ),
    );
    const startAt = new Date(Date.now() + 48 * HOUR);
    const endAt = new Date(Date.now() + 52 * HOUR);
    eventId = (
      await prisma.event.create({
        data: {
          clientId: booker,
          organizerId: foxer,
          name: `Night ${runId}`,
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
    const bookingId = (
      await prisma.booking.create({
        data: {
          eventId,
          userId: booker,
          guestCount: 5,
          totalAmount: 100,
          status: "confirmed",
          startAt,
          endAt,
        },
      })
    ).id;
    await prisma.bookingAttendee.create({
      data: {
        bookingId,
        userId: guest,
        firstName: "Gus",
        lastName: "Guest",
        inviteStatus: "accepted",
      },
    });
    serviceId = (
      await prisma.service.create({
        data: {
          name: `Photos ${runId}`,
          description: "A listing",
          price: 1000,
          billingRate: "daily",
          status: "available",
          ownerId: foxer,
          category: "photography",
        },
      })
    ).id;
    await prisma.serviceBooking.create({
      data: {
        serviceId,
        userId: gearClient,
        scheduledDate: startAt,
        location: "Manila",
        totalAmount: 100,
      },
    });
  });

  afterAll(async () => {
    await prisma.conversation.deleteMany({
      where: {
        OR: [{ userAId: { in: people() } }, { userBId: { in: people() } }],
      },
    });
    await prisma.serviceBooking.deleteMany({ where: { serviceId } });
    await prisma.service.deleteMany({ where: { id: serviceId } });
    await prisma.booking.deleteMany({ where: { eventId } });
    await prisma.event.deleteMany({ where: { id: eventId } });
    await prisma.messageRequestDecline.deleteMany({
      where: { foxerId: { in: people() } },
    });
    await prisma.notification.deleteMany({
      where: { userId: { in: people() } },
    });
    await prisma.user.deleteMany({ where: { id: { in: people() } } });
  });

  it("asks a Citizen with no tie to the Foxer first", async () => {
    const res = await post("/", foxer, { otherUserId: stranger });
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe("pending");
  });

  it("opens at once for a Citizen who booked the Foxer's event", async () => {
    const res = await post("/", foxer, { otherUserId: booker });
    expect(res.body.data.status).toBe("accepted");
  });

  it("opens at once for a guest at the Foxer's event", async () => {
    const res = await post("/", foxer, { otherUserId: guest });
    expect(res.body.data.status).toBe("accepted");
  });

  it("opens at once for a Citizen who booked the Foxer's service", async () => {
    const res = await post("/", foxer, { otherUserId: gearClient });
    expect(res.body.data.status).toBe("accepted");
  });

  it("opens at once between Foxers, and from a Citizen to a Foxer", async () => {
    expect(
      (await post("/", foxer, { otherUserId: otherFoxer })).body.data.status,
    ).toBe("accepted");
    expect(
      (await post("/", decliner, { otherUserId: otherFoxer })).body.data.status,
    ).toBe("accepted");
  });

  it("lets the Foxer send one message, then waits", async () => {
    const chat = (await post("/", foxer, { otherUserId: stranger })).body.data;
    // Not in the Citizen's Requests until something is sent.
    expect((await inbox(stranger)).map((c) => c.id)).not.toContain(chat.id);

    const first = await post(`/${chat.id}/messages`, foxer, {
      content: "Hi! Want to see our New Year lineup?",
    });
    expect(first.status).toBe(200);
    const second = await post(`/${chat.id}/messages`, foxer, {
      content: "Hello?",
    });
    expect(second.status).toBe(403);
    expect(second.body.message).toMatch(/accept/);

    const row = (await inbox(stranger)).find((c) => c.id === chat.id);
    expect(row?.isIncomingRequest).toBe(true);
    const told = await prisma.notification.findFirst({
      where: { userId: stranger, type: "message_request" },
    });
    expect(told).not.toBeNull();
  });

  it("lets only one of several sends at once through while waiting", async () => {
    const chat = (await post("/", foxer, { otherUserId: racer })).body.data;
    const sends = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        post(`/${chat.id}/messages`, foxer, { content: `Hi ${i}` }),
      ),
    );
    const codes = sends.map((r) => r.status).sort();
    expect(codes).toEqual([200, 403, 403, 403, 403]);
    const saved = await prisma.message.count({
      where: {
        conversationId: chat.id,
        senderId: foxer,
        type: { not: "system" },
      },
    });
    expect(saved).toBe(1);
  });

  it("opens once the Citizen replies", async () => {
    const chat = (await post("/", foxer, { otherUserId: stranger })).body.data;
    expect(
      (await post(`/${chat.id}/messages`, stranger, { content: "Sure" }))
        .status,
    ).toBe(200);
    const now = await prisma.conversation.findUnique({
      where: { id: chat.id },
    });
    expect(now?.status).toBe("accepted");
    expect(
      (await post(`/${chat.id}/messages`, foxer, { content: "Great" })).status,
    ).toBe(200);
  });

  it("keeps a declined Foxer from asking again for a while", async () => {
    const chat = (await post("/", foxer, { otherUserId: decliner })).body.data;
    expect(chat.status).toBe("pending");
    await post(`/${chat.id}/messages`, foxer, { content: "Hi" });
    expect((await post(`/${chat.id}/decline`, decliner)).status).toBe(200);

    const again = await post("/", foxer, { otherUserId: decliner });
    expect(again.status).toBe(403);
    expect(again.body.code).toBe("MESSAGE_REQUEST_COOLDOWN");

    await prisma.messageRequestDecline.update({
      where: { foxerId_citizenId: { foxerId: foxer, citizenId: decliner } },
      data: { declinedAt: new Date(Date.now() - 31 * 24 * HOUR) },
    });
    const later = await post("/", foxer, { otherUserId: decliner });
    expect(later.status).toBe(200);
    expect(later.body.data.status).toBe("pending");
  });
});
