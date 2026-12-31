import {
  describe,
  it,
  expect,
  vi,
  beforeAll,
  afterAll,
  beforeEach,
} from "vitest";

const stripeApi = vi.hoisted(() => ({
  retrieve: vi.fn(),
  refund: vi.fn(),
}));
vi.mock("stripe", () => ({
  default: class {
    paymentIntents = { retrieve: stripeApi.retrieve, cancel: vi.fn() };
    refunds = { create: stripeApi.refund };
  },
}));

import request from "supertest";
import type { BookingStatus, SystemRole } from "@prisma/client";
import { prisma } from "../src/utils/prisma";
import { createTestToken } from "./setup";
import app from "../src/app";
import { bookingCache } from "../src/utils/cache-namespaces";
import PayoutSvc from "../src/modules/payout/payout.service";
import BookingRepo from "../src/modules/booking/booking.repository";

/** A booking's status follows its payment and check-in (#553). */
describe("booking status rules (HTTP)", () => {
  const run = Math.random().toString(36).slice(2, 8);
  type Person = { id: string; email: string; systemRole: SystemRole };
  let client: Person, host: Person, door: Person, stranger: Person;
  let eventId: string, bookingId: string, assetId: string, serviceId: string;
  const ids = { asset: "", service: "" };
  const day = 86_400_000;
  const startAt = new Date(Date.now() + 10 * day);
  const endAt = new Date(startAt.getTime() + day);
  const kinds = ["asset", "service"] as const;
  type Kind = (typeof kinds)[number];
  let payout: Record<"event" | Kind, ReturnType<typeof vi.spyOn>>;

  const makeUser = (name: string) =>
    prisma.user.create({
      data: {
        email: `status_${name}_${run}@test.com`,
        password: "pw",
        name,
        isEmailVerified: true,
      },
      select: { id: true, email: true, systemRole: true },
    });
  const call = (
    method: "patch" | "post" | "delete",
    u: Person,
    path: string,
    body: object = {},
  ) =>
    request(app)
      [method](`/api/v1${path}`)
      .set(
        "Authorization",
        `Bearer ${createTestToken(u.id, u.email, [], u.systemRole)}`,
      )
      .send(body);
  const setEvent = async (status: BookingStatus) => {
    await prisma.booking.update({
      where: { id: bookingId },
      data: { status, checkedIn: false },
    });
    await bookingCache.invalidateAll();
  };
  const eventStatus = async () =>
    (await prisma.booking.findUniqueOrThrow({ where: { id: bookingId } }))
      .status;
  const askEvent = (u: Person, status: string) =>
    call("patch", u, `/bookings/${bookingId}/status`, { status });
  const item = (k: Kind) =>
    k === "asset"
      ? prisma.assetBooking.findUniqueOrThrow({ where: { id: ids.asset } })
      : prisma.serviceBooking.findUniqueOrThrow({ where: { id: ids.service } });
  const setItem = (
    k: Kind,
    data: {
      status: BookingStatus;
      paymentStatus?: "pending" | "paid";
      paymentTransactionId?: string | null;
    },
  ) =>
    k === "asset"
      ? prisma.assetBooking.update({ where: { id: ids.asset }, data })
      : prisma.serviceBooking.update({ where: { id: ids.service }, data });
  /** Moves an item booking so it ends at `end`, an hour long (api#984). */
  const setItemEnd = (k: Kind, end: Date) => {
    const start = new Date(end.getTime() - 3_600_000);
    return k === "asset"
      ? prisma.assetBooking.update({
          where: { id: ids.asset },
          data: { startDate: start, endDate: end },
        })
      : prisma.serviceBooking.update({
          where: { id: ids.service },
          data: { scheduledDate: start, endDate: end },
        });
  };
  /** Puts an item booking back on the dates it was made with. */
  const resetItemDates = (k: Kind) =>
    k === "asset"
      ? prisma.assetBooking.update({
          where: { id: ids.asset },
          data: { startDate: startAt, endDate: endAt },
        })
      : prisma.serviceBooking.update({
          where: { id: ids.service },
          data: { scheduledDate: startAt, endDate: null },
        });
  const path = (k: Kind) => `/${k}/bookings/${ids[k]}`;
  const intent = (k: Kind, over: object = {}) => ({
    id: `pi_${k}_${run}`,
    status: "succeeded",
    amount: 10_000,
    currency: "php",
    metadata: { bookingId: ids[k] },
    ...over,
  });
  const pay = (k: Kind, u = client, transactionId = `pi_${k}_${run}`) =>
    call("post", u, `${path(k)}/confirm`, {
      transactionId,
      method: "stripe",
      amount: 100,
    });

  beforeAll(async () => {
    client = await makeUser("client");
    host = await makeUser("host");
    door = await makeUser("door");
    stranger = await makeUser("stranger");
    eventId = (
      await prisma.event.create({
        data: {
          clientId: client.id,
          organizerId: host.id,
          name: `Status ${run}`,
          description: "d",
          eventCategory: "other",
          startAt,
          endAt,
          guestCount: 5,
          totalAmount: 100,
        },
      })
    ).id;
    bookingId = (
      await prisma.booking.create({
        data: {
          eventId,
          userId: client.id,
          guestCount: 5,
          totalAmount: 100,
          status: "pending",
          startAt,
          endAt,
          ticketCode: `BKG-S${run}`,
        },
      })
    ).id;
    await prisma.appointment.create({
      data: {
        eventId,
        userId: door.id,
        kind: "organizer",
        status: "active",
        permissions: ["booking:check-in"],
        appointedById: host.id,
      },
    });
    const listing = {
      ownerId: host.id,
      name: `Listing ${run}`,
      description: "d",
      price: 100,
      billingRate: "daily" as const,
      // Priced in its country's currency, so it can be paid (api#559).
      currency: "PHP",
      country: "Philippines",
    };
    assetId = (
      await prisma.asset.create({ data: { ...listing, category: "other" } })
    ).id;
    serviceId = (
      await prisma.service.create({ data: { ...listing, category: "design" } })
    ).id;
    ids.asset = (
      await prisma.assetBooking.create({
        data: {
          assetId,
          userId: client.id,
          startDate: startAt,
          endDate: endAt,
          totalAmount: 100,
        },
      })
    ).id;
    ids.service = (
      await prisma.serviceBooking.create({
        data: {
          serviceId,
          userId: client.id,
          scheduledDate: startAt,
          location: "Manila",
          totalAmount: 100,
        },
      })
    ).id;
    payout = {
      event: vi
        .spyOn(PayoutSvc, "createPayoutsForEventBooking")
        .mockResolvedValue(undefined),
      asset: vi
        .spyOn(PayoutSvc, "createPayoutsForAssetBooking")
        .mockResolvedValue(undefined),
      service: vi
        .spyOn(PayoutSvc, "createPayoutsForServiceBooking")
        .mockResolvedValue(undefined),
    };
  });

  beforeEach(async () => {
    for (const s of Object.values(payout)) s.mockClear();
    stripeApi.retrieve.mockReset();
    stripeApi.refund.mockReset();
    stripeApi.refund.mockResolvedValue({ id: "re_1", status: "succeeded" });
    const mine = {
      OR: [{ assetBookingId: ids.asset }, { serviceBookingId: ids.service }],
    };
    await prisma.refund.deleteMany({ where: mine });
    await prisma.payment.deleteMany({ where: mine });
    await setEvent("pending");
    for (const k of kinds) {
      await setItem(k, {
        status: "pending",
        paymentStatus: "pending",
        paymentTransactionId: null,
      });
      await resetItemDates(k);
    }
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    const mine = {
      OR: [{ assetBookingId: ids.asset }, { serviceBookingId: ids.service }],
    };
    await prisma.refund.deleteMany({ where: mine });
    await prisma.payment.deleteMany({ where: mine });
    await prisma.assetBooking.deleteMany({ where: { assetId } });
    await prisma.serviceBooking.deleteMany({ where: { serviceId } });
    await prisma.asset.deleteMany({ where: { id: assetId } });
    await prisma.service.deleteMany({ where: { id: serviceId } });
    await prisma.passportStamp.deleteMany({ where: { bookingId } });
    await prisma.appointment.deleteMany({ where: { eventId } });
    await prisma.booking.deleteMany({ where: { eventId } });
    await prisma.event.deleteMany({ where: { id: eventId } });
    await prisma.user.deleteMany({
      where: {
        id: { in: [client, host, door, stranger].map((u) => u.id) },
      },
    });
  });

  describe("event bookings", () => {
    it("are never confirmed, reopened or cancelled as a status", async () => {
      for (const from of ["pending", "confirmed", "active"] as const) {
        for (const to of ["pending", "confirmed", "cancelled"]) {
          await setEvent(from);
          for (const u of [client, host]) {
            expect((await askEvent(u, to)).status, `${from} ${to}`).toBe(409);
          }
          expect(await eventStatus()).toBe(from);
        }
      }
    });

    it("can't start or complete before they are paid", async () => {
      for (const to of ["active", "completed"]) {
        expect((await askEvent(host, to)).status).toBe(409);
      }
      expect((await askEvent(client, "active")).status).toBe(409);
      const arrival = await call(
        "patch",
        client,
        `/bookings/${bookingId}/confirm-arrival`,
      );
      expect(arrival.status).toBe(400);
      expect(await eventStatus()).toBe("pending");
      expect(payout.event).not.toHaveBeenCalled();
    });

    it("are completed by the host or a helper, not by who booked", async () => {
      // api#899: a stranger is told the booking doesn't exist; anyone who
      // can see it is still told no.
      for (const [u, status] of [
        [client, 403],
        [stranger, 404],
      ] as const) {
        await setEvent("confirmed");
        expect((await askEvent(u, "completed")).status, u.email).toBe(status);
        expect(await eventStatus()).toBe("confirmed");
      }
      expect(payout.event).not.toHaveBeenCalled();
      for (const u of [host, door]) {
        payout.event.mockClear();
        await setEvent("confirmed");
        expect((await askEvent(u, "completed")).status).toBe(200);
        expect(await eventStatus()).toBe("completed");
        expect(payout.event).toHaveBeenCalledTimes(1);
      }
    });

    it("are started by the client or the host, once paid", async () => {
      for (const u of [client, host]) {
        await setEvent("confirmed");
        expect((await askEvent(u, "active")).status).toBe(200);
        expect(await eventStatus()).toBe("active");
      }
      for (const [u, status] of [
        [door, 403],
        [stranger, 404],
      ] as const) {
        await setEvent("confirmed");
        expect((await askEvent(u, "active")).status, u.email).toBe(status);
      }
      const arrival = await call(
        "patch",
        client,
        `/bookings/${bookingId}/confirm-arrival`,
      );
      expect(arrival.status).toBe(200);
    });

    it("don't change once finished", async () => {
      for (const from of ["completed", "cancelled"] as const) {
        await setEvent(from);
        for (const to of ["active", "completed", "confirmed", "cancelled"]) {
          expect((await askEvent(host, to)).status, `${from} ${to}`).toBe(409);
        }
        await BookingRepo.markConfirmed(bookingId);
        expect(await eventStatus()).toBe(from);
      }
      expect(payout.event).not.toHaveBeenCalled();
      await setEvent("completed");
      const cancel = await call(
        "post",
        client,
        `/bookings/${bookingId}/cancel`,
      );
      expect(cancel.status).toBeGreaterThanOrEqual(400);
      expect(await eventStatus()).toBe("completed");
    });

    /** The event, confirmed and starting `fromNow` ms away, 6 hours long. */
    const setEventAt = async (fromNow: number) => {
      const startAt = new Date(Date.now() + fromNow);
      await prisma.booking.update({
        where: { id: bookingId },
        data: { startAt, endAt: new Date(startAt.getTime() + 6 * 3_600_000) },
      });
      await setEvent("confirmed");
    };

    it("refuses the booking's code outside the door window, paying nothing", async () => {
      const ticketCode = `BKG-S${run}`;
      // 4 hours early, then 4 hours after it ended.
      for (const fromNow of [4 * 3_600_000, -10 * 3_600_000]) {
        await setEventAt(fromNow);
        const res = await call("patch", host, "/bookings/check-in", {
          ticketCode,
        });
        expect(res.status).toBe(409);
        expect(await eventStatus()).toBe("confirmed");
      }
      expect(payout.event).not.toHaveBeenCalled();
    });

    it("pay out once when several people check in at once", async () => {
      await setEventAt(0);
      const ticketCode = `BKG-S${run}`;
      const all = await Promise.all(
        [host, door, host, door].map((u) =>
          call("patch", u, "/bookings/check-in", { ticketCode }),
        ),
      );
      expect(all.map((r) => r.status)).toEqual([200, 200, 200, 200]);
      expect(all.filter((r) => r.body.payoutTriggered)).toHaveLength(1);
      expect(payout.event).toHaveBeenCalledTimes(1);
    });
  });

  describe.each(kinds)("%s bookings", (k) => {
    const ask = (u: Person, status: string) =>
      call("patch", u, `${path(k)}/status`, { status });

    it("are never confirmed, reopened or cancelled as a status", async () => {
      for (const from of ["pending", "confirmed", "active"] as const) {
        for (const to of ["pending", "confirmed", "cancelled"]) {
          await setItem(k, { status: from });
          for (const u of [client, host]) {
            expect((await ask(u, to)).status, `${from} ${to}`).toBe(409);
          }
          expect((await item(k)).status).toBe(from);
        }
      }
    });

    it("can't start or complete before they are paid", async () => {
      expect((await ask(host, "active")).status).toBe(409);
      expect((await ask(client, "active")).status).toBe(409);
      expect((await ask(host, "completed")).status).toBe(409);
      const arrival = await call("patch", client, `${path(k)}/confirm-arrival`);
      expect(arrival.status).toBe(400);
      expect((await item(k)).status).toBe("pending");
      expect(payout[k]).not.toHaveBeenCalled();
    });

    it("are completed by the owner, not by who booked, and once", async () => {
      await setItem(k, { status: "confirmed" });
      // api#899: a stranger is answered like a missing booking.
      expect((await ask(client, "completed")).status).toBe(403);
      const missing = await call(
        "patch",
        stranger,
        `/${k}/bookings/00000000-0000-4000-8000-000000000000/status`,
        { status: "completed" },
      );
      const strangers = await ask(stranger, "completed");
      expect(strangers.status).toBe(missing.status);
      expect(strangers.body).toEqual(missing.body);
      // api#984: not before the customer confirms it, nor before it is over.
      expect((await ask(host, "completed")).status).toBe(409);
      await setItem(k, { status: "active" });
      expect((await ask(host, "completed")).status).toBe(409);
      expect((await item(k)).status).toBe("active");
      // Nor while the customer still has time to report a problem.
      await setItemEnd(k, new Date(Date.now() - day));
      expect((await ask(host, "completed")).status).toBe(409);
      expect(payout[k]).not.toHaveBeenCalled();
      await setItemEnd(k, new Date(Date.now() - 4 * day));
      const all = await Promise.all(
        [1, 2, 3].map(() => ask(host, "completed")),
      );
      expect(all.map((r) => r.status).sort()).toEqual([200, 409, 409]);
      expect((await item(k)).status).toBe("completed");
      expect(payout[k]).toHaveBeenCalledTimes(1);
    });

    it("are started by either side once paid", async () => {
      for (const u of [client, host]) {
        await setItem(k, { status: "confirmed" });
        expect((await ask(u, "active")).status).toBe(200);
      }
      await setItem(k, { status: "confirmed" });
      const arrival = await call("patch", client, `${path(k)}/confirm-arrival`);
      expect(arrival.status).toBe(200);
      expect((await item(k)).status).toBe("active");
    });

    it("don't change once finished or while disputed", async () => {
      for (const from of ["completed", "cancelled", "disputed"] as const) {
        await setItem(k, { status: from });
        for (const to of ["active", "completed", "cancelled"]) {
          expect((await ask(host, to)).status, `${from} ${to}`).toBe(409);
        }
        for (const [u, m, p] of [
          [client, "delete", ""],
          [client, "patch", "/dispute"],
          [client, "patch", "/confirm-arrival"],
          [host, "patch", "/provider-cancel"],
        ] as const) {
          const res = await call(m, u, path(k) + p, { reason: "test reason" });
          expect(res.status, `${from} ${p}`).toBe(400);
        }
        expect((await item(k)).status).toBe(from);
      }
      expect(stripeApi.refund).not.toHaveBeenCalled();
    });

    it("are confirmed by a payment Stripe knows", async () => {
      stripeApi.retrieve.mockResolvedValue(intent(k));
      expect((await pay(k)).status).toBe(200);
      expect(await item(k)).toMatchObject({
        status: "confirmed",
        paymentStatus: "paid",
      });
      // The success page opening again changes nothing.
      expect((await pay(k)).status).toBe(200);
      await setItem(k, { status: "completed" });
      expect((await pay(k)).status).toBe(200);
      expect((await item(k)).status).toBe("completed");
      expect(stripeApi.retrieve).toHaveBeenCalledTimes(1);
    });

    it("take the currency of the listing's country only (api#559)", async () => {
      stripeApi.retrieve.mockResolvedValue(intent(k, { currency: "usd" }));
      expect((await pay(k)).status).toBe(409);
      stripeApi.retrieve.mockResolvedValue(intent(k));
      expect((await pay(k)).status).toBe(200);
    });

    it("are not confirmed by any other payment", async () => {
      const refused: [object, number][] = [
        [{ status: "requires_payment_method" }, 409],
        [{ metadata: { bookingId } }, 403],
        [{ metadata: {} }, 403],
        [{ amount: 9_999 }, 409],
        [{ currency: "idr" }, 409],
      ];
      for (const [over, status] of refused) {
        stripeApi.retrieve.mockResolvedValue(intent(k, over));
        expect((await pay(k)).status, JSON.stringify(over)).toBe(status);
      }
      stripeApi.retrieve.mockRejectedValue(new Error("no such intent"));
      expect((await pay(k)).status).toBe(502);
      expect((await pay(k, client, "cash")).status).toBe(400);
      stripeApi.retrieve.mockResolvedValue(intent(k));
      expect((await pay(k, stranger)).status).toBe(400);
      expect(await item(k)).toMatchObject({
        status: "pending",
        paymentStatus: "pending",
      });
      const payments = await prisma.payment.count({
        where: { providerReference: `pi_${k}_${run}` },
      });
      expect(payments).toBe(0);
    });

    it("refund once when cancelled twice at once", async () => {
      await setItem(k, {
        status: "confirmed",
        paymentStatus: "paid",
        paymentTransactionId: `pi_${k}_${run}`,
      });
      const all = await Promise.all(
        [1, 2, 3].map(() =>
          call("patch", host, `${path(k)}/provider-cancel`, {
            reason: "test reason",
          }),
        ),
      );
      expect(all.map((r) => r.status).sort()).toEqual([200, 400, 400]);
      expect(stripeApi.refund).toHaveBeenCalledTimes(1);
      expect((await item(k)).status).toBe("cancelled");
    });

    it("either complete or cancel, never both", async () => {
      await setItem(k, {
        status: "confirmed",
        paymentStatus: "paid",
        paymentTransactionId: `pi_${k}_${run}`,
      });
      const [done, gone] = await Promise.all([
        ask(host, "completed"),
        call("patch", host, `${path(k)}/provider-cancel`, {
          reason: "test reason",
        }),
      ]);
      expect([done.status, gone.status].filter((s) => s === 200)).toHaveLength(
        1,
      );
      expect(
        payout[k].mock.calls.length + stripeApi.refund.mock.calls.length,
      ).toBe(1);
    });
  });
});
