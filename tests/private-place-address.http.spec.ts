import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { BookingStatus, SystemRole } from "@prisma/client";
import request from "supertest";
import app from "../src/app";
import { prisma } from "../src/utils/prisma";
import { bookingCache } from "../src/utils/cache-namespaces";
import { createTestToken } from "./setup";
import InvitationSvc, {
  hashToken,
} from "../src/modules/invitation/invitation.service";
import RoleAssignmentSvc from "../src/modules/admin/role-assignment.service";
import EventTemplateSvc from "../src/modules/event-template/event-template.service";

const letters = vi.hoisted(() => [] as Record<string, unknown>[]);
vi.mock("../src/modules/invitation/invitation-letter.pdf", async (real) => {
  const actual =
    await real<
      typeof import("../src/modules/invitation/invitation-letter.pdf")
    >();
  return {
    ...actual,
    renderLetter: (data: Parameters<typeof actual.renderLetter>[0]) => {
      letters.push(data as unknown as Record<string, unknown>);
      return actual.renderLetter(data);
    },
  };
});

/**
 * Who gets a private Place's address, and when they stop getting it (api#840).
 * Everything goes through the HTTP routes. Only the clock is moved.
 */
describe("a private Place's address", () => {
  const run = Math.random().toString(36).slice(2, 8);
  const HOUR = 3_600_000;
  const DAY = 24 * HOUR;
  const STREET = `12 Mabini Street, Purok ${run}`;
  const NOTES = `Gate code ${run}`;
  const LAT = 14.115312;
  const LNG = 120.962134;

  const PEOPLE = [
    "creator",
    "foxer",
    "coordinator",
    "helper",
    "supplier",
    "booker",
    "invited",
    "joiner",
    "stranger",
    "otherFoxer",
    "admin",
    "admin2",
    "secretary",
  ] as const;
  type Who = (typeof PEOPLE)[number];
  const ROLES: Partial<Record<Who, SystemRole>> = {
    admin: "admin",
    admin2: "admin",
    secretary: "admin_secretary",
  };
  const id = {} as Record<Who, string>;
  const token = {} as Record<Who, string>;

  let place = "";
  let template = "";
  let service = "";
  // Made again for each test.
  let event = "";
  let booking = "";
  let invitation = { id: "", token: "" };
  let startAt = new Date();
  let endAt = new Date();

  const get = (path: string, who?: Who) => {
    const r = request(app).get(`/api/v1${path}`);
    return who ? r.set("Authorization", `Bearer ${token[who]}`) : r;
  };
  const send = (
    method: "post" | "patch" | "put" | "delete",
    path: string,
    who: Who | undefined,
    body: object = {},
  ) => {
    const r = request(app)[method](`/api/v1${path}`);
    if (who) r.set("Authorization", `Bearer ${token[who]}`);
    return r.send(body);
  };

  const full = () => ({
    addressLine: STREET,
    lat: LAT,
    lng: LNG,
    notes: NOTES,
  });
  const publicOnly = () => ({
    type: "place",
    id: place,
    name: `Garcia home ${run}`,
    city: "City of Tagaytay",
    state: "Cavite",
    country: "Philippines",
  });
  /** Nothing anywhere in a response gives the address away. */
  const expectNoAddress = (body: unknown) => {
    const text = JSON.stringify(body);
    for (const secret of ["Mabini", NOTES, "14.1153", "120.9621"]) {
      expect(text).not.toContain(secret);
    }
  };
  const expectFull = async (who: Who, eventId = event) => {
    const res = await get(`/places/event/${eventId}`, who);
    expect(res.status, who).toBe(200);
    expect(res.body.data, who).toMatchObject(full());
  };
  const expectPublic = async (who: Who, eventId = event) => {
    const res = await get(`/places/event/${eventId}`, who);
    expect(res.status, who).toBe(200);
    expect(res.body.data, who).toEqual(publicOnly());
  };
  /** Moves only `Date`, so the database and the server keep working. */
  const at = (when: Date | number) =>
    vi.useFakeTimers({ toFake: ["Date"], now: when });

  const makePlace = async (who: Who, name: string, over: object = {}) =>
    (
      await prisma.place.create({
        data: {
          creatorId: id[who],
          name: `${name} ${run}`,
          addressLine: STREET,
          city: "City of Tagaytay",
          state: "Cavite",
          lat: LAT,
          lng: LNG,
          notes: NOTES,
          ...over,
        },
      })
    ).id;
  const makeEvent = async (over: object = {}) =>
    (
      await prisma.event.create({
        data: {
          clientId: id.booker,
          organizerId: id.foxer,
          templateId: template,
          placeId: place,
          name: `Garden party ${run}`,
          description: "d",
          eventCategory: "social",
          startAt,
          endAt,
          guestCount: 10,
          totalAmount: 0,
          requestStatus: "approved",
          ...over,
        },
      })
    ).id;
  const book = async (who: Who, status: BookingStatus = "confirmed") =>
    (
      await prisma.booking.create({
        data: {
          eventId: event,
          userId: id[who],
          guestCount: 10,
          totalAmount: 0,
          status,
          startAt,
          endAt,
        },
      })
    ).id;
  const guest = async (over: object = {}) => {
    const link = `tok-${Math.random().toString(36).slice(2)}-${run}`;
    const row = await prisma.bookingAttendee.create({
      data: {
        bookingId: booking,
        firstName: "Ana",
        lastName: "Guest",
        invitedAt: new Date(),
        invitationTokenHash: hashToken(link),
        ...over,
      },
    });
    return { id: row.id, token: link };
  };
  const supply = () =>
    prisma.eventServiceTransaction.create({
      data: {
        eventId: event,
        serviceId: service,
        providerId: id.supplier,
        agreedPrice: 100,
        status: "approved",
      },
    });
  const appoint = (who: Who, kind: "organizer" | "check_in_helper") =>
    prisma.appointment.create({
      data: {
        kind,
        status: "active",
        eventId: event,
        userId: id[who],
        appointedById: id.foxer,
        permissions:
          kind === "organizer"
            ? ["booking:check-in", "event:message-attendees"]
            : ["booking:check-in"],
      },
    });
  const makePublic = async () => {
    await prisma.bookingPublicListing.create({
      data: {
        bookingId: booking,
        name: `Open garden ${run}`,
        description: "Come along",
        openSpots: 5,
        agreedAt: new Date(),
      },
    });
  };

  const clear = async () => {
    const mine = { in: Object.values(id) };
    await prisma.emailOutbox.deleteMany({
      where: { to: { endsWith: `${run}@test.com` } },
    });
    await prisma.notification.deleteMany({ where: { userId: mine } });
    await prisma.placeAddressGrant.deleteMany({ where: { adminId: mine } });
    await prisma.auditLog.deleteMany({ where: { actorId: mine } });
    await prisma.booking.deleteMany({
      where: { event: { organizerId: mine } },
    });
    await prisma.event.deleteMany({ where: { organizerId: mine } });
  };

  beforeAll(async () => {
    process.env.PUBLIC_EVENTS = "true";
    for (const who of PEOPLE) {
      const email = `addr_${who}_${run}@test.com`.toLowerCase();
      const systemRole = ROLES[who] ?? "user";
      const user = await prisma.user.create({
        data: {
          email,
          password: "pw",
          name: `${who} Person`,
          systemRole,
          isEmailVerified: true,
        },
      });
      id[who] = user.id;
      token[who] = createTestToken(
        user.id,
        email,
        // The roles themselves never open an address.
        who === "otherFoxer" || who === "foxer"
          ? ["eventFoxer", "providerFoxer"]
          : [],
        systemRole,
      );
    }
    place = await makePlace("creator", "Garcia home");
    template = (
      await prisma.eventTemplate.create({
        data: {
          ownerId: id.foxer,
          name: `Garden package ${run}`,
          description: "d",
          category: "social",
          targetCity: "City of Tagaytay",
          targetCountry: "Philippines",
          // A pin saved on the package, right on the private Place.
          lat: LAT,
          lng: LNG,
        },
      })
    ).id;
    service = (
      await prisma.service.create({
        data: {
          ownerId: id.supplier,
          category: "entertainment",
          name: `Garden DJ ${run}`,
          description: "d",
          price: 100,
          billingRate: "hourly",
          status: "available",
        },
      })
    ).id;
  });

  beforeEach(async () => {
    letters.length = 0;
    startAt = new Date(Date.now() + 10 * DAY);
    endAt = new Date(startAt.getTime() + 6 * HOUR);
    event = await makeEvent();
    booking = await book("booker");
    invitation = await guest({
      userId: id.invited,
      inviteStatus: "accepted",
      respondedAt: new Date(),
    });
    await prisma.bookingAttendee.create({
      data: {
        bookingId: booking,
        userId: id.joiner,
        firstName: "Jo",
        lastName: "Joiner",
        inviteStatus: "accepted",
        joinedAt: new Date(),
      },
    });
    await supply();
    await appoint("coordinator", "organizer");
    await appoint("helper", "check_in_helper");
    await bookingCache.invalidateAll();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    await clear();
    await bookingCache.invalidateAll();
  });

  afterAll(async () => {
    delete process.env.PUBLIC_EVENTS;
    const mine = { in: Object.values(id) };
    await prisma.eventTemplate.deleteMany({ where: { ownerId: mine } });
    await prisma.service.deleteMany({ where: { ownerId: mine } });
    await prisma.place.deleteMany({ where: { creatorId: mine } });
    await prisma.user.deleteMany({ where: { id: mine } });
  });

  describe("who sees it", () => {
    it.each([
      "creator",
      "foxer",
      "coordinator",
      "supplier",
      "booker",
      "invited",
      "joiner",
    ] as const)("the %s does", async (who) => {
      await expectFull(who);
    });

    it.each([
      "helper",
      "stranger",
      "otherFoxer",
      "admin",
      "secretary",
    ] as const)("the %s gets name, city, province and country", async (who) => {
      await expectPublic(who);
    });

    it("signed out gets nothing", async () => {
      const res = await get(`/places/event/${event}`);
      expect(res.status).toBe(401);
      expectNoAddress(res.body);
    });

    it("running another event held there opens nothing on this one", async () => {
      const other = await makeEvent({
        clientId: id.stranger,
        organizerId: id.otherFoxer,
        templateId: null,
      });
      await expectFull("otherFoxer", other);
      await expectPublic("otherFoxer");
      await expectPublic("foxer", other);
      await expectPublic("coordinator", other);
      await expectPublic("supplier", other);
    });

    it.each([
      ["pending", false],
      ["confirmed", true],
      ["active", true],
      ["completed", true],
      ["cancelled", false],
      ["disputed", false],
    ] as const)(
      "a %s booking: the booker, the guest and the joiner alike (%s)",
      async (status, sees) => {
        await prisma.booking.update({
          where: { id: booking },
          data: { status },
        });
        for (const who of ["booker", "invited", "joiner"] as const) {
          await (sees ? expectFull(who) : expectPublic(who));
        }
      },
    );

    it.each([
      ["free", { totalAmount: 0 }],
      ["paid", { totalAmount: 500, stripePaymentId: `pi_addr_${run}` }],
    ])("a %s booking counts the same", async (_kind, data) => {
      await prisma.booking.update({ where: { id: booking }, data });
      await expectFull("booker");
      await expectFull("invited");
    });

    it.each(["pending", "declined", "cancelled"] as const)(
      "an invitation that is %s opens nothing",
      async (inviteStatus) => {
        await prisma.bookingAttendee.update({
          where: { id: invitation.id },
          data: { inviteStatus },
        });
        await expectPublic("invited");
      },
    );
  });

  describe("how it ends, on the next request", () => {
    it("a Supplier's line is no longer approved", async () => {
      await expectFull("supplier");
      for (const status of ["cancelled", "rejected", "pending"] as const) {
        await prisma.eventServiceTransaction.updateMany({
          where: { eventId: event },
          data: { status },
        });
        await expectPublic("supplier");
      }
    });

    it("an Event Coordinator's assignment ends", async () => {
      await expectFull("coordinator");
      await prisma.appointment.updateMany({
        where: { eventId: event, userId: id.coordinator },
        data: { status: "ended", endedAt: new Date() },
      });
      await expectPublic("coordinator");
    });

    it("the event goes to another Event Foxer", async () => {
      await expectFull("foxer");
      await prisma.event.update({
        where: { id: event },
        data: { organizerId: id.otherFoxer },
      });
      await expectPublic("foxer");
      await expectFull("otherFoxer");
    });

    it("someone who joined leaves", async () => {
      await makePublic();
      await expectFull("joiner");
      const left = await send(
        "delete",
        `/bookings/public/${booking}/join`,
        "joiner",
      );
      expect(left.status).toBe(200);
      await expectPublic("joiner");
    });

    it("the event is cancelled: everyone but the Place's creator, at once", async () => {
      await prisma.event.update({
        where: { id: event },
        data: { eventStatus: "cancelled" },
      });
      for (const who of [
        "foxer",
        "coordinator",
        "supplier",
        "booker",
        "invited",
        "joiner",
      ] as const) {
        await expectPublic(who);
      }
      await expectFull("creator");
    });
  });

  describe("the window after the scheduled end", () => {
    const guests = ["supplier", "booker", "invited", "joiner"] as const;
    const staff = ["foxer", "coordinator"] as const;

    it("guests and Suppliers: up to 24 hours, not at 24 hours", async () => {
      at(endAt.getTime() + DAY - 1);
      for (const who of guests) await expectFull(who);
      at(endAt.getTime() + DAY);
      for (const who of guests) await expectPublic(who);
      at(endAt.getTime() + DAY + 1);
      for (const who of guests) await expectPublic(who);
    });

    it("the Event Foxer and Coordinators: up to seven days, not at seven", async () => {
      at(endAt.getTime() + 7 * DAY - 1);
      for (const who of staff) await expectFull(who);
      at(endAt.getTime() + 7 * DAY);
      for (const who of staff) await expectPublic(who);
      await expectFull("creator");
    });

    it("a completed event or booking changes neither", async () => {
      await prisma.event.update({
        where: { id: event },
        data: { eventStatus: "completed" },
      });
      await prisma.booking.update({
        where: { id: booking },
        data: { status: "completed" },
      });
      at(endAt.getTime() + DAY - 1);
      for (const who of [...guests, ...staff]) await expectFull(who);
    });

    it("cancelling wins over a window still open", async () => {
      at(endAt.getTime() + HOUR);
      await expectFull("foxer");
      await prisma.event.update({
        where: { id: event },
        data: { eventStatus: "cancelled" },
      });
      await expectPublic("foxer");
      await expectPublic("booker");
    });

    it("a moved event moves it, later and earlier", async () => {
      const move = (by: number) =>
        prisma.event.update({
          where: { id: event },
          data: {
            startAt: new Date(startAt.getTime() + by),
            endAt: new Date(endAt.getTime() + by),
          },
        });
      at(endAt.getTime() + 2 * DAY);
      await expectPublic("booker");
      await move(3 * DAY);
      await expectFull("booker");
      await expectFull("supplier");
      await move(-8 * DAY);
      await expectPublic("booker");
      await expectPublic("foxer");
    });
  });

  describe("an admin's grant", () => {
    const REASON = {
      purpose: "Checking a guest's safety report",
      reference: "CASE-104",
    };
    const grant = (who: Who, body: object = REASON) =>
      send("post", `/places/${place}/address-grants`, who, body);
    const audits = (action: string) =>
      prisma.auditLog.findMany({
        where: { action, actorId: { in: Object.values(id) } },
        orderBy: { createdAt: "asc" },
      });

    it("opens the address for an hour, and records the grant and each read", async () => {
      expect((await get(`/places/${place}`, "admin")).body.data).toEqual(
        publicOnly(),
      );
      const res = await grant("admin");
      expect(res.status).toBe(201);
      expect(res.body.data).toMatchObject({ placeId: place, ...REASON });
      expect(
        Date.parse(res.body.data.expiresAt) -
          Date.parse(res.body.data.createdAt),
      ).toBe(HOUR);
      expectNoAddress(res.body);

      const opened = await get(`/places/${place}`, "admin");
      expect(opened.body.data).toMatchObject(full());
      await expectFull("admin");

      expect(await audits("place.address.grant")).toMatchObject([
        {
          actorId: id.admin,
          targetId: place,
          outcome: "allowed",
          metadata: { grantId: res.body.data.id, ...REASON },
        },
      ]);
      const reads = await audits("place.address.view");
      expect(reads).toMatchObject([
        { targetId: place, metadata: { from: "place" } },
        { targetId: place, metadata: { from: "event", eventId: event } },
      ]);
      expectNoAddress(reads);
    });

    it("ends at 60 minutes; reading doesn't extend it", async () => {
      const res = await grant("admin");
      const ends = Date.parse(res.body.data.expiresAt);
      at(ends - 1);
      await expectFull("admin");
      at(ends);
      await expectPublic("admin");
      expect((await get(`/places/${place}`, "admin")).body.data).toEqual(
        publicOnly(),
      );
    });

    it("is for one admin and one Place", async () => {
      await grant("admin");
      await expectPublic("admin2");
      const second = await makePlace("creator", "Second home");
      const res = await get(`/places/${second}`, "admin");
      expect(res.status).toBe(200);
      expectNoAddress(res.body);
    });

    it("needs a purpose and a reference", async () => {
      for (const body of [
        {},
        { purpose: REASON.purpose },
        { reference: REASON.reference },
        { ...REASON, purpose: "   " },
        { ...REASON, reference: "" },
      ]) {
        expect((await grant("admin", body)).status).toBe(400);
      }
      await expectPublic("admin");
    });

    it.each(["secretary", "stranger", "foxer"] as const)(
      "the %s can't have one, and the attempt is recorded",
      async (who) => {
        expect((await grant(who)).status).toBe(403);
        expect(
          await prisma.placeAddressGrant.count({ where: { placeId: place } }),
        ).toBe(0);
        expect(await audits("place.address.grant")).toMatchObject([
          { actorId: id[who], outcome: "refused" },
        ]);
      },
    );

    it("ends with the admin role, and doesn't come back with it", async () => {
      await grant("admin");
      await expectFull("admin");
      const actor = { userId: id.admin2, email: "admin2@test.com" };
      await RoleAssignmentSvc.changeSystemRole(actor, id.admin, "user");
      // The token still says admin, as an old session would.
      await expectPublic("admin");
      await RoleAssignmentSvc.changeSystemRole(actor, id.admin, "admin");
      await expectPublic("admin");
    });

    it("the role is read from the database, not the session", async () => {
      await grant("admin");
      await prisma.user.update({
        where: { id: id.admin },
        data: { systemRole: "user" },
      });
      try {
        await expectPublic("admin");
        expect((await grant("admin")).status).toBe(403);
      } finally {
        await prisma.user.update({
          where: { id: id.admin },
          data: { systemRole: "admin" },
        });
      }
    });

    /** The database refuses to store this kind of audit record. */
    const withoutAudit = async (action: string, test: () => Promise<void>) => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const name = `audit_down_${run}`;
      await prisma.$executeRawUnsafe(
        `CREATE FUNCTION ${name}() RETURNS trigger AS $$ BEGIN IF NEW.action = '${action}' THEN RAISE EXCEPTION 'down'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`,
      );
      await prisma.$executeRawUnsafe(
        `CREATE TRIGGER ${name} BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION ${name}()`,
      );
      try {
        await test();
      } finally {
        await prisma.$executeRawUnsafe(`DROP TRIGGER ${name} ON audit_logs`);
        await prisma.$executeRawUnsafe(`DROP FUNCTION ${name}()`);
      }
    };

    it("a read that can't be recorded is refused", async () => {
      await grant("admin");
      await withoutAudit("place.address.view", async () => {
        for (const path of [`/places/${place}`, `/places/event/${event}`]) {
          const res = await get(path, "admin");
          expect(res.status).toBe(503);
          expect(res.body.code).toBe("AUDIT_UNAVAILABLE");
          expectNoAddress(res.body);
        }
        // Nobody else depends on that record.
        await expectFull("booker");
      });
    });

    it("a grant that can't be recorded isn't given", async () => {
      await withoutAudit("place.address.grant", async () => {
        const res = await grant("admin");
        expect(res.status).toBe(503);
        expect(res.body.code).toBe("AUDIT_UNAVAILABLE");
      });
      expect(
        await prisma.placeAddressGrant.count({ where: { placeId: place } }),
      ).toBe(0);
      await expectPublic("admin");
    });

    it("opens nothing in tickets, only where the address is asked for", async () => {
      await grant("admin");
      for (const path of [
        `/bookings/${booking}`,
        `/bookings/user/${id.booker}`,
      ]) {
        const res = await get(path, "admin");
        expect(res.status).toBe(200);
        expectNoAddress(res.body);
      }
      expect(await audits("place.address.view")).toHaveLength(0);
    });
  });

  describe("an invitation", () => {
    const view = (link: string, who?: Who) => get(`/invitations/${link}`, who);
    const answer = (link: string, status: string, who?: Who) =>
      send("patch", `/invitations/${link}/respond`, who, { status });
    const nobody = { email: `addr_friend_${run}@test.com` };

    it("the link alone never opens it, before or after a yes", async () => {
      const held = await guest(nobody);
      const before = await view(held.token);
      expect(before.body.data).toMatchObject({
        address: null,
        addressStatus: "accept",
      });
      const yes = await answer(held.token, "accepted");
      expect(yes.status).toBe(200);
      expect(yes.body.data).toMatchObject({
        status: "accepted",
        address: null,
        addressStatus: "sign_in",
      });
      const after = await view(held.token);
      expect(after.body.data).toMatchObject({
        address: null,
        addressStatus: "sign_in",
      });
      for (const res of [before, yes, after]) expectNoAddress(res.body);
    });

    it("a yes given without an account stands: linking it opens the address", async () => {
      const held = await guest({
        email: `addr_stranger_${run}@test.com`,
        inviteStatus: "accepted",
        respondedAt: new Date(),
      });
      const signedIn = await view(held.token, "stranger");
      expect(signedIn.body.data).toMatchObject({
        status: "accepted",
        address: null,
        addressStatus: "link_account",
      });
      expectNoAddress(signedIn.body);
      const linked = await answer(held.token, "accepted", "stranger");
      expect(linked.body.data).toMatchObject({
        address: STREET,
        addressStatus: "visible",
      });
      expect((await view(held.token, "stranger")).body.data.address).toBe(
        STREET,
      );
      await expectFull("stranger");
      // The same link in someone else's hands.
      for (const res of [
        await view(held.token),
        await view(held.token, "otherFoxer"),
        await answer(held.token, "accepted", "otherFoxer"),
      ]) {
        expect(res.body.data).toMatchObject({
          address: null,
          addressStatus: "sign_in",
        });
        expectNoAddress(res.body);
      }
    });

    it("a matching email isn't enough until the invitation is linked", async () => {
      const held = await guest({
        email: `addr_stranger_${run}@test.com`,
        inviteStatus: "accepted",
        respondedAt: new Date(),
      });
      const res = await get(
        `/bookings/attendees/${held.id}/invitation`,
        "stranger",
      );
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({
        address: null,
        addressStatus: "link_account",
        hasAccount: true,
      });
      expectNoAddress(res.body);
      await expectPublic("stranger");
    });

    it("the bound guest sees it by link and by id, until they decline", async () => {
      const byId = () =>
        get(`/bookings/attendees/${invitation.id}/invitation`, "invited");
      expect((await byId()).body.data.address).toBe(STREET);
      expect((await view(invitation.token, "invited")).body.data.address).toBe(
        STREET,
      );
      const no = await answer(invitation.token, "declined", "invited");
      expect(no.status).toBe(200);
      expectNoAddress(no.body);
      expectNoAddress((await byId()).body);
      await expectPublic("invited");
    });

    it("a cancelled event or booking hides it", async () => {
      await prisma.event.update({
        where: { id: event },
        data: { eventStatus: "cancelled" },
      });
      const hidden = { address: null, addressStatus: "unavailable" };
      expect((await view(invitation.token, "invited")).body.data).toMatchObject(
        hidden,
      );
      await prisma.booking.update({
        where: { id: booking },
        data: { status: "cancelled" },
      });
      expect((await view(invitation.token, "invited")).body.data).toMatchObject(
        hidden,
      );
    });

    it("the letter never has it: by link, for the guest or for the host", async () => {
      const byId = `/bookings/attendees/${invitation.id}/invitation/letter`;
      for (const res of [
        await get(`/invitations/${invitation.token}/letter`).buffer(true),
        await get(byId, "invited").buffer(true),
        await get(byId, "booker").buffer(true),
      ]) {
        expect(res.status).toBe(200);
        expect(res.headers["cache-control"]).toBe("private, no-store");
      }
      expect(letters).toHaveLength(3);
      for (const letter of letters) {
        expect(letter).toMatchObject({ address: null, isPrivatePlace: true });
        expectNoAddress(letter);
      }
    });

    it("the 'You're going' email says where to find it instead", async () => {
      const held = await guest(nobody);
      await answer(held.token, "accepted");
      const row = await prisma.emailOutbox.findFirstOrThrow({
        where: { dedupeKey: `guest_going:${held.id}` },
      });
      expect(row.payload).toMatchObject({
        venueAddress: null,
        isPrivatePlace: true,
      });
      expectNoAddress(row);
    });
  });

  describe("tickets and booking reads", () => {
    const ticket = async () =>
      (await get(`/bookings/user/${id.booker}`, "booker")).body.data.find(
        (b: { id: string }) => b.id === booking,
      );

    it("carry the Place, its spot and its notes for the booker", async () => {
      const mine = await ticket();
      expect(mine.event.place).toMatchObject(full());
      // Not where today's apps read a spot: they save it on the device.
      expect(mine.event).toMatchObject({ lat: null, lng: null });
      const [upcoming] = (await get("/bookings/upcoming", "booker")).body.data;
      expect(upcoming.event.place).toMatchObject(full());
      const one = await get(`/bookings/${booking}`, "booker");
      expect(one.body.data.event.place).toMatchObject(full());
    });

    it("carry it for a guest and the event's team who may read the booking", async () => {
      for (const who of [
        "invited",
        "joiner",
        "foxer",
        "coordinator",
      ] as const) {
        const res = await get(`/bookings/${booking}`, who);
        expect(res.status, who).toBe(200);
        expect(res.body.data.event.place, who).toMatchObject(full());
      }
    });

    it("a Check-in Helper and an admin read the booking without it", async () => {
      for (const who of ["helper", "admin"] as const) {
        const res = await get(`/bookings/${booking}`, who);
        expect(res.status, who).toBe(200);
        expect(res.body.data.event.place, who).toEqual(publicOnly());
        expectNoAddress(res.body);
      }
    });

    it("a pending booking has neither the address nor the package's pin", async () => {
      await prisma.booking.update({
        where: { id: booking },
        data: { status: "pending" },
      });
      const mine = await ticket();
      expect(mine.event).toMatchObject({
        lat: null,
        lng: null,
        place: publicOnly(),
      });
      expectNoAddress(mine);
    });

    it("an event at a Venue says it has no Place", async () => {
      await prisma.event.update({
        where: { id: event },
        data: { placeId: null },
      });
      const mine = await ticket();
      expect(mine.event.place).toBeNull();
      // Its package's pin, as before.
      expect(mine.event).toMatchObject({ lat: LAT, lng: LNG });
    });

    it("the cache never holds the address or the decision", async () => {
      // Warm, then change the rows behind the cache's back.
      expect((await ticket()).event.place).toMatchObject(full());
      await get(`/bookings/${booking}`, "booker");
      await prisma.event.update({
        where: { id: event },
        data: { eventStatus: "cancelled" },
      });
      expectNoAddress(await ticket());
      expectNoAddress((await get(`/bookings/${booking}`, "booker")).body);
      await prisma.event.update({
        where: { id: event },
        data: { eventStatus: "pending" },
      });
      expect((await ticket()).event.place).toMatchObject(full());
      at(endAt.getTime() + DAY);
      expectNoAddress(await ticket());
    });
  });

  describe("a public event", () => {
    const base = "/bookings/public";
    beforeEach(makePublic);

    it("never in the list, and only for people who joined", async () => {
      const list = await get(`${base}?limit=50`, "stranger");
      expect(list.body.data.some((e: { id: string }) => e.id === booking)).toBe(
        true,
      );
      expectNoAddress(list.body);
      const before = await get(`${base}/${booking}`, "stranger");
      expect(before.body.data).toMatchObject({ joined: false, address: null });
      expectNoAddress(before.body);

      const joined = await send("post", `${base}/${booking}/join`, "stranger");
      expect(joined.status).toBe(201);
      expect(joined.body.data.address).toBe(STREET);
      const after = await get(`${base}/${booking}`, "stranger");
      expect(after.body.data.address).toBe(STREET);

      await send("delete", `${base}/${booking}/join`, "stranger");
      expectNoAddress((await get(`${base}/${booking}`, "stranger")).body);
    });

    it("gone for people who joined a day after it ends, or once cancelled", async () => {
      const read = () => get(`${base}/${booking}`, "joiner");
      at(endAt.getTime() + DAY - 1);
      expect((await read()).body.data.address).toBe(STREET);
      at(endAt.getTime() + DAY);
      expect((await read()).body.data).toMatchObject({
        joined: true,
        address: null,
      });
      vi.useRealTimers();
      await prisma.event.update({
        where: { id: event },
        data: { eventStatus: "cancelled" },
      });
      expect((await read()).body.data.address).toBeNull();
    });
  });

  describe("after the event moves to another Place", () => {
    const NEXT = `77 Rizal Avenue, Purok ${run}`;
    let next = "";
    const history = (who: Who) =>
      get(`/places/event/${event}/location-changes`, who);
    const move = (reason = "The garden is flooded") =>
      send("post", `/places/event/${event}/location`, "foxer", {
        placeId: next,
        reason,
      });
    beforeEach(async () => {
      next = await makePlace("foxer", "Foxer hall", {
        addressLine: NEXT,
        lat: 14.2,
        lng: 121.1,
        notes: null,
      });
    });

    it("people get the new address, and nothing of the old one", async () => {
      const moved = await move();
      expect(moved.status).toBe(200);
      // Not even back to whoever moved it.
      expect(moved.body.data.change.toSnapshot.addressLine).toBe(NEXT);
      expectNoAddress(moved.body);
      for (const who of ["booker", "invited", "supplier", "foxer"] as const) {
        const now = await get(`/places/event/${event}`, who);
        expect(now.body.data.addressLine, who).toBe(NEXT);
        const res = await history(who);
        expect(res.status, who).toBe(200);
        expect(res.body.data).toHaveLength(1);
        expect(res.body.data[0].fromSnapshot).toEqual({
          placeId: place,
          name: `Garcia home ${run}`,
          city: "City of Tagaytay",
          state: "Cavite",
          country: "Philippines",
        });
        expect(res.body.data[0].toSnapshot.addressLine).toBe(NEXT);
        expectNoAddress(res.body);
      }
      expect((await history("stranger")).status).toBe(404);
      expect((await history("secretary")).status).toBe(404);
    });

    it("the record itself is kept whole", async () => {
      await move();
      const change = await prisma.eventLocationChange.findFirstOrThrow({
        where: { eventId: event },
      });
      expect(change.fromSnapshot).toMatchObject({ addressLine: STREET });
    });

    it("an earlier address of the same Place isn't the current one", async () => {
      await move();
      await prisma.place.update({
        where: { id: next },
        data: { addressLine: "1 Bonifacio Road" },
      });
      const [change] = (await history("booker")).body.data;
      expect(change.toSnapshot).not.toHaveProperty("addressLine");
    });

    it("an admin reads each Place in it only with a grant on that Place, recorded", async () => {
      await move();
      const plain = await history("admin");
      expect(plain.status).toBe(200);
      expectNoAddress(plain.body);
      expect(JSON.stringify(plain.body)).not.toContain("Rizal");

      await send("post", `/places/${place}/address-grants`, "admin", {
        purpose: "Checking where it was held",
        reference: "CASE-9",
      });
      const [change] = (await history("admin")).body.data;
      expect(change.fromSnapshot.addressLine).toBe(STREET);
      expect(change.toSnapshot).not.toHaveProperty("addressLine");
      expect(
        await prisma.auditLog.findMany({
          where: { action: "place.address.view", actorId: id.admin },
        }),
      ).toMatchObject([
        {
          targetId: place,
          metadata: { from: "location_history", eventId: event },
        },
      ]);
    });

    it("the reason guests read can't carry either address", async () => {
      for (const reason of [
        "Moving from 12 mabini street to my hall",
        `New address: ${NEXT}`,
      ]) {
        const res = await move(reason);
        expect(res.status).toBe(400);
        expect(res.body.code).toBe("REASON_ADDRESS");
      }
    });
  });

  describe("what is public about a Place", () => {
    const body = (name: string) => ({
      name,
      addressLine: "45 Peña St., Barangay San Jose",
      city: "City of Tagaytay",
      state: "Cavite",
      lat: 14.3,
      lng: 120.8,
    });

    it.each([
      "45 Peña St., Barangay San Jose",
      "Our home at 45 Peña St.",
      "our home - 45 PENA ST",
    ])("a name with the street address is refused: %s", async (name) => {
      const res = await send("post", "/places", "stranger", body(name));
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("PLACE_NAME_ADDRESS");
    });

    it("on edit too, whichever of the two changes", async () => {
      const made = await send(
        "post",
        "/places",
        "stranger",
        body(`Peña garden ${run}`),
      );
      expect(made.status).toBe(201);
      const edit = (patch: object) =>
        send("patch", `/places/${made.body.data.id}`, "stranger", patch);
      expect((await edit({ name: "45 Peña St" })).body.code).toBe(
        "PLACE_NAME_ADDRESS",
      );
      expect(
        (await edit({ addressLine: `Peña garden ${run}` })).body.code,
      ).toBe("PLACE_NAME_ADDRESS");
      expect((await edit({ name: "Garden 45" })).status).toBe(200);
    });

    it("a package's map pin is hidden while it is at a private Place, and gone once it leaves", async () => {
      const own = await makePlace("foxer", "Pin home");
      const stored = async () => {
        const [row] = await prisma.$queryRaw<
          { lat: number | null; lng: number | null }[]
        >`SELECT lat, lng FROM event_templates WHERE id = ${template}`;
        return row;
      };
      const HIDDEN = { lat: null, lng: null };
      const AWAY = { lat: 14.5995, lng: 120.9842 };
      const put = (pin: object) =>
        prisma.eventTemplate.update({
          where: { id: template },
          data: { placeId: null, isPublic: true, status: "published", ...pin },
        });
      try {
        await put({ lat: LAT, lng: LNG });
        await EventTemplateSvc.setPlace(template, id.foxer, own);
        expect(await stored()).toEqual({ lat: LAT, lng: LNG });

        // Alone, nested, and through the public routes.
        const select = { lat: true, lng: true };
        const alone = await prisma.eventTemplate.findUniqueOrThrow({
          where: { id: template },
          select,
        });
        expect([alone.lat, alone.lng]).toEqual([null, null]);
        const copy = { ...alone };
        expect([copy.lat, copy.lng]).toEqual([null, null]);
        expect(Object.keys(copy).sort()).toEqual(["lat", "lng"]);
        // As it is sent, or cached.
        expect(JSON.parse(JSON.stringify(alone))).toEqual(HIDDEN);
        const nested = await prisma.event.findUniqueOrThrow({
          where: { id: event },
          include: { template: true },
        });
        expect(nested.template).toMatchObject(HIDDEN);
        const inside = await prisma.$transaction((tx) =>
          tx.eventTemplate.findMany({ where: { id: template } }),
        );
        expect(inside[0]).toMatchObject(HIDDEN);
        for (const path of [
          `/event-templates/browse/${template}`,
          `/event-templates/browse?q=${encodeURIComponent(`Garden package ${run}`)}&limit=50`,
        ]) {
          const res = await get(path);
          expect(res.status, path).toBe(200);
          expect(JSON.stringify(res.body), path).toContain(template);
          expectNoAddress(res.body);
        }

        // It can't be given one there.
        await EventTemplateSvc.updateTemplate({
          id: template,
          ownerId: id.foxer,
          data: { name: `Garden package ${run}`, ...AWAY },
        });
        expect(await stored()).toEqual({ lat: LAT, lng: LNG });

        // Leaving the Place drops it, however far from the Place it was.
        await EventTemplateSvc.clearPlace(template, id.foxer);
        expect(await stored()).toEqual(HIDDEN);
        await put(AWAY);
        await EventTemplateSvc.setPlace(template, id.foxer, own);
        await EventTemplateSvc.clearPlace(template, id.foxer);
        expect(await stored()).toEqual(HIDDEN);
      } finally {
        await put({
          lat: LAT,
          lng: LNG,
          isPublic: false,
          status: "draft",
          needsNewPin: false,
        });
      }
    });

    it("after leaving, only a pin its host chooses anew is saved", async () => {
      const first = await makePlace("foxer", "First home");
      const second = await makePlace("foxer", "Second home");
      const AWAY = { lat: 14.5995, lng: 120.9842 };
      const path = `/event-templates/${template}`;
      const pin = async () => {
        const row = await prisma.eventTemplate.findUniqueOrThrow({
          where: { id: template },
          select: { lat: true, lng: true },
        });
        return [row.lat, row.lng];
      };
      const save = async (body: object) => {
        expect((await send("put", path, "foxer", body)).status).toBe(200);
        return pin();
      };
      const asked = async () =>
        (await get(path, "foxer")).body.template.needsNewPin;
      const move = (method: "put" | "delete", placeId?: string) =>
        send(method, `${path}/place`, "foxer", placeId ? { placeId } : {});
      await prisma.eventTemplate.update({
        where: { id: template },
        data: { lat: LAT, lng: LNG },
      });
      try {
        expect(await asked()).toBe(false);
        // Never at a Place: saved as before.
        expect(await save(AWAY)).toEqual([AWAY.lat, AWAY.lng]);
        expect(await save({ lat: LAT, lng: LNG })).toEqual([LAT, LNG]);

        expect((await move("put", first)).body.result.needsNewPin).toBe(false);
        expect((await move("put", second)).body.result.needsNewPin).toBe(true);
        // Not while it is at a Place, confirmed or not.
        await save({ ...AWAY, confirmPin: true });
        const left = await move("delete");
        expect(left.status).toBe(200);
        expect(left.body.result.needsNewPin).toBe(true);
        expect(await pin()).toEqual([null, null]);
        expect(await asked()).toBe(true);

        // The old pin, sent again with a save by an app that still holds it.
        expect(await save({ lat: LAT, lng: LNG })).toEqual([null, null]);
        expect(await save({ lat: LAT, lng: LNG, confirmPin: false })).toEqual([
          null,
          null,
        ]);
        // Confirming without a whole pin confirms nothing.
        expect(await save({ confirmPin: true })).toEqual([null, null]);
        expect(await save({ lat: LAT, confirmPin: true })).toEqual([
          null,
          null,
        ]);
        expect(await asked()).toBe(true);

        expect(await save({ ...AWAY, confirmPin: true })).toEqual([
          AWAY.lat,
          AWAY.lng,
        ]);
        expect(await asked()).toBe(false);
        expect(await save({ lat: 10.3, lng: 123.9 })).toEqual([10.3, 123.9]);

        // Nobody else learns it was at one.
        await prisma.eventTemplate.update({
          where: { id: template },
          data: { isPublic: true, status: "published", needsNewPin: true },
        });
        for (const res of [
          await get(`/event-templates/browse/${template}`),
          await get(path, "admin"),
        ]) {
          expect(res.status).toBe(200);
          expect(JSON.stringify(res.body)).not.toContain("needsNewPin");
        }
      } finally {
        await prisma.eventTemplate.update({
          where: { id: template },
          data: {
            placeId: null,
            lat: LAT,
            lng: LNG,
            isPublic: false,
            status: "draft",
            needsNewPin: false,
          },
        });
      }
    });

    it("distances to other listings don't give it away once access ends", async () => {
      const other = await prisma.service.create({
        data: {
          ownerId: id.otherFoxer,
          category: "entertainment",
          name: `Near DJ ${run}`,
          description: "d",
          price: 100,
          billingRate: "hourly",
          status: "available",
          lat: LAT + 0.01,
          lng: LNG,
        },
      });
      const line = await supply();
      const near = async () => {
        const res = await get(
          `/event-transactions/${line.id}/replacements?kind=service`,
          "foxer",
        );
        expect(res.status).toBe(200);
        return res.body.data.find(
          (c: { itemId: string }) => c.itemId === other.id,
        );
      };
      expect((await near()).distanceKm).toBeCloseTo(1.1, 1);
      at(endAt.getTime() + 7 * DAY);
      token.foxer = createTestToken(id.foxer, `addr_foxer_${run}@test.com`, [
        "eventFoxer",
        "providerFoxer",
      ]);
      expect((await near()).distanceKm).toBeNull();
    });
  });

  describe("an account with another email than the invited one", () => {
    const view = (link: string, who?: Who) => get(`/invitations/${link}`, who);
    const answer = (link: string, status: string, who?: Who) =>
      send("patch", `/invitations/${link}/respond`, who, { status });
    // Meant for `otherFoxer`, forwarded to `stranger`.
    const YES = { inviteStatus: "accepted", respondedAt: new Date(0) } as const;
    const forwarded = (over: object = {}) =>
      guest({ email: `addr_otherfoxer_${run}@test.com`, ...YES, ...over });
    const row = (attendee: string) =>
      prisma.bookingAttendee.findUniqueOrThrow({
        where: { id: attendee },
        select: { userId: true, inviteStatus: true, respondedAt: true },
      });
    const list = (who?: Who) =>
      get(`/bookings/${booking}/invitation-claims`, who);
    const decide = (
      claim: string,
      decision: string,
      who: Who | undefined = "booker",
    ) =>
      send("patch", `/bookings/invitation-claims/${claim}`, who, { decision });
    const open = async () =>
      (await list("booker")).body.data as { id: string }[];
    const notices = (who: Who, type: string) =>
      prisma.notification.findMany({ where: { userId: id[who], type } });
    const audits = (attendee: string) =>
      prisma.auditLog.findMany({ where: { targetId: attendee } });

    it("asks the booker, and gets nothing until they approve", async () => {
      const held = await forwarded();
      const before = await view(held.token, "stranger");
      expect(before.body.data).toMatchObject({
        addressStatus: "link_account",
        accountLink: "needs_approval",
      });
      const asked = await answer(held.token, "accepted", "stranger");
      expect(asked.status).toBe(200);
      expect(asked.body.data).toMatchObject({
        status: "accepted",
        hasAccount: false,
        address: null,
        addressStatus: "link_account",
        accountLink: "pending",
      });
      const seen = await view(held.token, "stranger");
      expect(seen.body.data.accountLink).toBe("pending");
      for (const res of [before, asked, seen]) expectNoAddress(res.body);
      expect(await row(held.id)).toEqual({ userId: null, ...YES });
      await expectPublic("stranger");
      expect(
        (await get(`/bookings/attendees/${held.id}/invitation`, "stranger"))
          .status,
      ).toBe(404);
      expect((await get(`/bookings/${booking}`, "stranger")).status).not.toBe(
        200,
      );

      // The booker sees who asks, with the email masked.
      const waiting = await list("booker");
      expect(waiting.body.data).toEqual([
        {
          id: expect.any(String),
          attendeeId: held.id,
          guestName: "Ana Guest",
          requester: {
            name: "stranger Person",
            photo: null,
            email: "a***@test.com",
          },
          requestedAt: expect.any(String),
        },
      ]);
      expectNoAddress(waiting.body);
      expect(waiting.headers["cache-control"]).toBe("private, no-store");
      await vi.waitFor(async () =>
        expect(
          await notices("booker", "BOOKING_INVITATION_CLAIM"),
        ).toHaveLength(1),
      );
      const [notice] = await notices("booker", "BOOKING_INVITATION_CLAIM");
      expect(notice.metadata).toMatchObject({
        bookingId: booking,
        attendeeId: held.id,
        claimId: waiting.body.data[0].id,
        link: expect.stringContaining(`/booking/${booking}`),
      });
      expectNoAddress(notice);

      const ok = await decide(waiting.body.data[0].id, "approved");
      expect(ok.status).toBe(200);
      expect(ok.body.data).toEqual({
        id: waiting.body.data[0].id,
        status: "approved",
      });
      // The guest's own answer is as it was.
      expect(await row(held.id)).toEqual({ userId: id.stranger, ...YES });
      expect((await view(held.token, "stranger")).body.data).toMatchObject({
        hasAccount: true,
        address: STREET,
        addressStatus: "visible",
        accountLink: "linked",
      });
      await expectFull("stranger");
      expect(await open()).toEqual([]);
      expect(await audits(held.id)).toMatchObject([
        {
          actorId: id.booker,
          action: "invitationClaim.approved",
          outcome: "allowed",
          metadata: { bookingId: booking, requesterId: id.stranger },
        },
      ]);
      await vi.waitFor(async () => {
        expect(
          await notices("stranger", "BOOKING_INVITATION_CLAIM_APPROVED"),
        ).toHaveLength(1);
        expect(
          (await notices("booker", "BOOKING_INVITATION_CLAIM"))[0].isRead,
        ).toBe(true);
      });

      // Taking the guest off ends it at once.
      await send("delete", `/bookings/attendees/${held.id}`, "booker");
      await expectPublic("stranger");
      expect((await view(held.token, "stranger")).status).toBe(404);
    });

    it("a first yes is recorded, asks once however often it is tapped", async () => {
      const held = await forwarded({
        inviteStatus: "pending",
        respondedAt: null,
      });
      expect((await view(held.token, "stranger")).body.data).toMatchObject({
        addressStatus: "accept",
        accountLink: "needs_approval",
      });
      await Promise.all(
        [1, 2, 3].map(() => answer(held.token, "accepted", "stranger")),
      );
      const after = await row(held.id);
      expect(after).toMatchObject({ inviteStatus: "accepted", userId: null });
      // Asking again leaves the answer's time alone.
      await answer(held.token, "accepted", "stranger");
      expect((await row(held.id)).respondedAt).toEqual(after.respondedAt);
      expect(await open()).toHaveLength(1);
      await new Promise((r) => setTimeout(r, 300));
      expect(await notices("booker", "BOOKING_INVITATION_CLAIM")).toHaveLength(
        1,
      );
    });

    it("a request never locks out the invited guest", async () => {
      const held = await forwarded();
      await answer(held.token, "accepted", "stranger");
      const [claim] = await open();
      expect((await view(held.token, "otherFoxer")).body.data.accountLink).toBe(
        "available",
      );
      const mine = await answer(held.token, "accepted", "otherFoxer");
      expect(mine.body.data).toMatchObject({
        address: STREET,
        accountLink: "linked",
      });
      // What was asked is over: not listed, not approvable.
      expect(await open()).toEqual([]);
      const late = await decide(claim.id, "approved");
      expect(late.status).toBe(409);
      expect(late.body.code).toBe("CLAIM_CLOSED");
      expect((await row(held.id)).userId).toBe(id.otherFoxer);
      expect(await audits(held.id)).toEqual([]);
      expect((await view(held.token, "stranger")).body.data).toMatchObject({
        addressStatus: "sign_in",
        accountLink: null,
      });
      await expectPublic("stranger");
    });

    it("nor when they sign up with the invited email later", async () => {
      const held = await forwarded();
      await answer(held.token, "accepted", "stranger");
      expect(await InvitationSvc.linkVerifiedEmail(id.otherFoxer)).toBe(1);
      expect((await row(held.id)).userId).toBe(id.otherFoxer);
      expect(await open()).toEqual([]);
    });

    it("someone else's taps don't use up the invited guest's answers", async () => {
      const held = await forwarded();
      let last = 200;
      for (let i = 0; i < 12; i++) {
        last = (await answer(held.token, "accepted", "stranger")).status;
      }
      expect(last).toBe(429);
      expect((await answer(held.token, "accepted", "otherFoxer")).status).toBe(
        200,
      );
    });

    it("a no is final for that account, until a new link is sent", async () => {
      const held = await forwarded();
      await answer(held.token, "accepted", "stranger");
      const [claim] = await open();
      expect((await decide(claim.id, "declined")).status).toBe(200);
      expect(await row(held.id)).toEqual({ userId: null, ...YES });
      expect(await audits(held.id)).toMatchObject([
        { action: "invitationClaim.declined" },
      ]);
      const again = await answer(held.token, "accepted", "stranger");
      expect(again.body.data).toMatchObject({
        address: null,
        accountLink: "declined",
      });
      expect(await open()).toEqual([]);
      await expectPublic("stranger");
      await vi.waitFor(async () =>
        expect(
          await notices("stranger", "BOOKING_INVITATION_CLAIM_DECLINED"),
        ).toHaveLength(1),
      );

      await send(
        "post",
        `/bookings/attendees/${held.id}/invitation/resend`,
        "booker",
      );
      expect(
        await prisma.invitationClaim.count({ where: { attendeeId: held.id } }),
      ).toBe(0);
    });

    it("a new link closes the requests made with the old one", async () => {
      const held = await forwarded();
      await answer(held.token, "accepted", "stranger");
      const [claim] = await open();
      await send(
        "post",
        `/bookings/attendees/${held.id}/invitation/resend`,
        "booker",
      );
      expect(await open()).toEqual([]);
      expect((await decide(claim.id, "approved")).status).toBe(404);
      expect((await row(held.id)).userId).toBeNull();
    });

    it("saying no takes the request back", async () => {
      const held = await forwarded();
      await answer(held.token, "accepted", "stranger");
      await answer(held.token, "declined", "stranger");
      expect(
        await prisma.invitationClaim.count({ where: { attendeeId: held.id } }),
      ).toBe(0);
      expect(await row(held.id)).toMatchObject({
        userId: null,
        inviteStatus: "declined",
      });
    });

    it("the same decision twice is fine, the opposite one refused", async () => {
      const held = await forwarded();
      await answer(held.token, "accepted", "stranger");
      const [claim] = await open();
      await decide(claim.id, "approved");
      expect((await decide(claim.id, "approved")).status).toBe(200);
      const no = await decide(claim.id, "declined");
      expect(no.status).toBe(409);
      expect(no.body.code).toBe("CLAIM_DECIDED");
      expect((await row(held.id)).userId).toBe(id.stranger);
      expect(await audits(held.id)).toHaveLength(1);
    });

    it("two accounts approved at once: one gets it", async () => {
      const held = await forwarded();
      await answer(held.token, "accepted", "stranger");
      await answer(held.token, "accepted", "admin");
      const claims = await open();
      expect(claims).toHaveLength(2);
      const both = await Promise.all(
        claims.map((c) => decide(c.id, "approved")),
      );
      expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(await audits(held.id)).toHaveLength(1);
    });

    it("one account can't be given two places on a booking", async () => {
      const a = await forwarded();
      const b = await forwarded({ email: `addr_second_${run}@test.com` });
      await answer(a.token, "accepted", "stranger");
      await answer(b.token, "accepted", "stranger");
      const claims = await open();
      expect(claims).toHaveLength(2);
      const both = await Promise.all(
        claims.map((c) => decide(c.id, "approved")),
      );
      expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(
        await prisma.bookingAttendee.count({
          where: { bookingId: booking, userId: id.stranger },
        }),
      ).toBe(1);
    });

    it("only the booker sees and answers requests", async () => {
      const held = await forwarded();
      await answer(held.token, "accepted", "stranger");
      const [claim] = await open();
      for (const who of [
        "foxer",
        "coordinator",
        "creator",
        "stranger",
        "invited",
        "admin",
      ] as const) {
        expect((await list(who)).status, who).toBe(404);
        expect((await decide(claim.id, "approved", who)).status, who).toBe(404);
      }
      expect((await list()).status).toBe(401);
      expect(
        (
          await send(
            "patch",
            `/bookings/invitation-claims/${claim.id}`,
            undefined,
            { decision: "approved" },
          )
        ).status,
      ).toBe(401);
      expect((await decide(claim.id, "pending")).status).toBe(400);
      expect((await row(held.id)).userId).toBeNull();
    });

    it("never an unverified or deleted account, also after it asked", async () => {
      const account = (data: object) =>
        prisma.user.update({ where: { id: id.stranger }, data });
      for (const [off, on] of [
        [{ isEmailVerified: false }, { isEmailVerified: true }],
        [{ deletedAt: new Date() }, { deletedAt: null }],
      ]) {
        const held = await forwarded();
        await account(off);
        try {
          const res = await answer(held.token, "accepted", "stranger");
          expect(res.body.data?.accountLink ?? null).toBeNull();
          expect(await open()).toEqual([]);
          await account(on);
          await answer(held.token, "accepted", "stranger");
          const [claim] = await open();
          await account(off);
          expect(await open()).toEqual([]);
          expect((await decide(claim.id, "approved")).body.code).toBe(
            "CLAIM_CLOSED",
          );
          expect((await row(held.id)).userId).toBeNull();
        } finally {
          await account(on);
        }
      }
    });

    it("nothing to approve once removed, declined, cancelled or over", async () => {
      const held = await forwarded();
      await answer(held.token, "accepted", "stranger");
      const [claim] = await open();
      const refused = async () => {
        expect(await open()).toEqual([]);
        const res = await decide(claim.id, "approved");
        expect(res.status).toBe(409);
        expect(res.body.code).toBe("CLAIM_CLOSED");
        expect((await row(held.id)).userId).toBeNull();
        // Still waiting: the refusal wrote nothing.
        expect(
          await prisma.invitationClaim.findUniqueOrThrow({
            where: { id: claim.id },
          }),
        ).toMatchObject({ status: "pending", decidedAt: null });
      };
      const attendee = (inviteStatus: "accepted" | "declined" | "cancelled") =>
        prisma.bookingAttendee.update({
          where: { id: held.id },
          data: { inviteStatus },
        });
      for (const status of ["declined", "cancelled"] as const) {
        await attendee(status);
        await refused();
      }
      await attendee("accepted");
      for (const status of ["cancelled", "disputed"] as const) {
        await prisma.booking.update({
          where: { id: booking },
          data: { status },
        });
        await refused();
      }
      await prisma.booking.update({
        where: { id: booking },
        data: { status: "confirmed" },
      });
      await prisma.event.update({
        where: { id: event },
        data: { eventStatus: "cancelled" },
      });
      await refused();
      await prisma.event.update({
        where: { id: event },
        data: { eventStatus: "ongoing" },
      });
      at(endAt.getTime() + DAY);
      await refused();
      at(endAt.getTime() + DAY - 1);
      expect((await decide(claim.id, "approved")).status).toBe(200);
    });

    it("can ask after the start, until access would end", async () => {
      const held = await forwarded();
      at(startAt.getTime() + HOUR);
      expect((await view(held.token, "stranger")).body).toMatchObject({
        code: "INVITATION_CLOSED",
        addressStatus: "link_account",
        accountLink: "needs_approval",
      });
      const asked = await answer(held.token, "accepted", "stranger");
      expect(asked.body.data).toMatchObject({
        address: null,
        accountLink: "pending",
      });
      const shut = await view(held.token, "stranger");
      expect(shut.body.accountLink).toBe("pending");
      expectNoAddress([asked.body, shut.body]);
      const other = await forwarded({ email: `addr_second_${run}@test.com` });
      at(endAt.getTime() + DAY);
      const late = await answer(other.token, "accepted", "stranger");
      expect(late.status).toBe(409);
      expect(late.body.code).toBe("INVITATION_CLOSED");
    });

    it("not recorded, not decided", async () => {
      const held = await forwarded();
      await answer(held.token, "accepted", "stranger");
      const [claim] = await open();
      // A booker whose audit row can't be written.
      const email = (
        await prisma.user.findUniqueOrThrow({ where: { id: id.booker } })
      ).email;
      const broken = createTestToken(id.booker, `${email}\u0000`);
      vi.spyOn(console, "error").mockImplementation(() => {});
      const res = await request(app)
        .patch(`/api/v1/bookings/invitation-claims/${claim.id}`)
        .set("Authorization", `Bearer ${broken}`)
        .send({ decision: "approved" });
      expect(res.status).toBe(503);
      expect(res.body.code).toBe("AUDIT_UNAVAILABLE");
      expect((await row(held.id)).userId).toBeNull();
      expect(await open()).toHaveLength(1);
    });
  });

  describe("linking an account after the event started", () => {
    const view = (link: string, who?: Who) => get(`/invitations/${link}`, who);
    const answer = (link: string, status: string, who?: Who) =>
      send("patch", `/invitations/${link}/respond`, who, { status });
    const nobody = { email: `addr_stranger_${run}@test.com` };
    const YES = { inviteStatus: "accepted", respondedAt: new Date(0) } as const;
    const holder = async (attendee: string) =>
      prisma.bookingAttendee.findUniqueOrThrow({
        where: { id: attendee },
        select: { userId: true, inviteStatus: true, respondedAt: true },
      });

    it("the closed invitation says how, and linking opens the address", async () => {
      const held = await guest({ ...nobody, ...YES });
      at(startAt.getTime() + HOUR);
      const out = await view(held.token);
      expect(out.status).toBe(409);
      expect(out.body).toMatchObject({
        code: "INVITATION_CLOSED",
        address: null,
        addressStatus: "sign_in",
      });
      expect(out.body.doorTeam).toBeDefined();
      const signedIn = await view(held.token, "stranger");
      expect(signedIn.body).toMatchObject({
        address: null,
        addressStatus: "link_account",
      });
      expectNoAddress([out.body, signedIn.body]);

      const linked = await answer(held.token, "accepted", "stranger");
      expect(linked.status).toBe(200);
      expect(linked.body.data).toMatchObject({
        status: "accepted",
        address: STREET,
        addressStatus: "visible",
      });
      // The answer itself is untouched.
      expect(await holder(held.id)).toEqual({ userId: id.stranger, ...YES });
      await expectFull("stranger");
      expect((await view(held.token, "stranger")).body).toMatchObject({
        address: STREET,
        addressStatus: "visible",
      });
      // Tapped twice.
      expect((await answer(held.token, "accepted", "stranger")).status).toBe(
        200,
      );
    });

    it("until 24 hours after the scheduled end, not at 24 hours", async () => {
      const first = await guest({ ...nobody, ...YES });
      at(endAt.getTime() + DAY - 1);
      expect((await answer(first.token, "accepted", "stranger")).status).toBe(
        200,
      );
      const second = await guest({ ...nobody, ...YES });
      at(endAt.getTime() + DAY);
      const res = await answer(second.token, "accepted", "otherFoxer");
      expect(res.status).toBe(409);
      expect((await holder(second.id)).userId).toBeNull();
      const seen = await view(second.token, "otherFoxer");
      expect(seen.status).toBe(409);
      expect(seen.body).not.toHaveProperty("addressStatus");
      expectNoAddress([res.body, seen.body]);
    });

    it("never a new answer: a pending or declined one stays closed", async () => {
      for (const inviteStatus of ["pending", "declined"] as const) {
        const held = await guest({ ...nobody, inviteStatus });
        at(startAt.getTime() + HOUR);
        for (const who of [undefined, "stranger"] as const) {
          const res = await answer(held.token, "accepted", who);
          expect(res.status).toBe(409);
          expect(res.body.code).toBe("INVITATION_CLOSED");
          expect((await view(held.token, who)).body).not.toHaveProperty(
            "addressStatus",
          );
        }
        expect(await holder(held.id)).toMatchObject({
          inviteStatus,
          userId: null,
        });
        vi.useRealTimers();
      }
    });

    it("a yes can't be turned into a no by then", async () => {
      const held = await guest({ ...nobody, ...YES });
      at(startAt.getTime() + HOUR);
      expect((await answer(held.token, "declined", "stranger")).status).toBe(
        409,
      );
      expect(await holder(held.id)).toEqual({ userId: null, ...YES });
    });

    it("never a revoked invitation, booking or event", async () => {
      const held = await guest({ ...nobody, ...YES });
      const refused = async (status: number) => {
        const res = await answer(held.token, "accepted", "stranger");
        expect(res.status).toBe(status);
        expect((await holder(held.id)).userId).toBeNull();
        const seen = await view(held.token, "stranger");
        expect(seen.status).toBe(status);
        expect(seen.body).not.toHaveProperty("addressStatus");
      };
      at(startAt.getTime() + HOUR);
      await prisma.event.update({
        where: { id: event },
        data: { eventStatus: "cancelled" },
      });
      await refused(409);
      await prisma.event.update({
        where: { id: event },
        data: { eventStatus: "ongoing" },
      });
      for (const status of ["cancelled", "disputed"] as const) {
        await prisma.booking.update({
          where: { id: booking },
          data: { status },
        });
        await refused(409);
      }
      await prisma.booking.update({
        where: { id: booking },
        data: { status: "confirmed" },
      });
      await prisma.bookingAttendee.update({
        where: { id: held.id },
        data: { inviteStatus: "cancelled" },
      });
      await refused(404);
    });

    it("never another guest's, the booker's, or an unverified account's", async () => {
      const held = await guest({ ...nobody, ...YES });
      at(startAt.getTime() + HOUR);
      // Bound to `invited` already.
      expect(
        (await answer(invitation.token, "accepted", "stranger")).status,
      ).toBe(409);
      expect((await holder(invitation.id)).userId).toBe(id.invited);
      expect((await answer(held.token, "accepted")).status).toBe(409);
      expect((await answer(held.token, "accepted", "booker")).status).toBe(409);
      expect((await answer(held.token, "accepted", "joiner")).status).toBe(409);
      const verified = (isEmailVerified: boolean) =>
        prisma.user.update({
          where: { id: id.stranger },
          data: { isEmailVerified },
        });
      await verified(false);
      try {
        expect((await answer(held.token, "accepted", "stranger")).status).toBe(
          409,
        );
      } finally {
        await verified(true);
      }
      expect((await holder(held.id)).userId).toBeNull();
    });

    it("tapped twice at once: linked once, and the loser isn't left out", async () => {
      const held = await guest({ ...nobody, ...YES });
      at(startAt.getTime() + HOUR);
      await Promise.all([
        answer(held.token, "accepted", "stranger"),
        answer(held.token, "accepted", "stranger"),
      ]);
      expect(await holder(held.id)).toEqual({ userId: id.stranger, ...YES });
    });

    it("signing up with the invited email links a yes, and only a yes", async () => {
      const email = `addr_stranger_${run}@test.com`;
      const yes = await guest({ email, ...YES });
      at(startAt.getTime() + HOUR);
      expect(await InvitationSvc.linkVerifiedEmail(id.stranger)).toBe(1);
      expect(await holder(yes.id)).toEqual({ userId: id.stranger, ...YES });
      // The booker isn't told someone is coming to a party already on.
      expect(
        await prisma.notification.count({
          where: { userId: id.booker, type: "BOOKING_INVITATION_ACCEPTED" },
        }),
      ).toBe(0);
      await prisma.bookingAttendee.delete({ where: { id: yes.id } });
      const pending = await guest({ email });
      expect(await InvitationSvc.linkVerifiedEmail(id.stranger)).toBe(0);
      expect((await holder(pending.id)).userId).toBeNull();
    });

    it("works from the app's notice too, by the invited email", async () => {
      const held = await guest({
        email: `addr_stranger_${run}@test.com`,
        ...YES,
      });
      at(startAt.getTime() + HOUR);
      const path = `/bookings/attendees/${held.id}`;
      expect((await get(`${path}/invitation`, "stranger")).body).toMatchObject({
        address: null,
        addressStatus: "link_account",
      });
      const res = await send("patch", `${path}/respond`, "stranger", {
        status: "accepted",
      });
      expect(res.status).toBe(200);
      expect((await get(`${path}/invitation`, "stranger")).body).toMatchObject({
        address: STREET,
        addressStatus: "visible",
      });
    });
  });

  it("every response that can carry it says private, no-store", async () => {
    await makePublic();
    const byId = `/bookings/attendees/${invitation.id}/invitation`;
    for (const [path, who] of [
      ["/places/mine", "creator"],
      [`/places/${place}`, "creator"],
      // Also when it carries none, and when it is refused.
      [`/places/${place}`, "stranger"],
      [`/places/${place}`, undefined],
      [`/places/event/${event}`, "booker"],
      [`/places/event/${event}`, "stranger"],
      [`/places/event/${event}/location-changes`, "booker"],
      [`/bookings/${booking}`, "booker"],
      ["/bookings/upcoming", "booker"],
      [`/bookings/user/${id.booker}`, "booker"],
      ["/bookings/public", "stranger"],
      [`/bookings/public/${booking}`, "joiner"],
      [`/invitations/${invitation.token}`, undefined],
      [`/invitations/${invitation.token}/letter`, undefined],
      [byId, "invited"],
      [`${byId}/letter`, "booker"],
    ] as [string, Who | undefined][]) {
      const res = await get(path, who);
      expect(res.headers["cache-control"], `${path} ${who}`).toBe(
        "private, no-store",
      );
    }
    for (const res of [
      await send("post", `/places/${place}/address-grants`, "admin"),
      await send("post", `/bookings/public/${booking}/join`, "stranger"),
      await send(
        "patch",
        `/invitations/${invitation.token}/respond`,
        "invited",
        { status: "accepted" },
      ),
    ]) {
      expect(res.headers["cache-control"]).toBe("private, no-store");
    }
  });
});
