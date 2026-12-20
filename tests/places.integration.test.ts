import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import app from "../src/app";
import { prisma } from "../src/utils/prisma";
import { createTestToken } from "./setup";
import {
  canSeePlaceAddress,
  placeForViewer,
} from "../src/modules/place/place-view";

/** Places: ownership, reuse and address privacy (epic #517, api#518, api#519). */
describe("places", () => {
  const run = Math.random().toString(36).slice(2, 8);
  const ids = { owner: "", other: "", admin: "", secretary: "" };
  const tokens = { owner: "", other: "", admin: "", secretary: "" };

  const home = {
    name: `Garcia home ${run}`,
    addressLine: "12 Mabini Street, Barangay San Jose",
    city: "City of Tagaytay",
    state: "Cavite",
    country: "Philippines",
    lat: 14.1153,
    lng: 120.9621,
    notes: "Gate code 4521",
  };

  const as = (who: keyof typeof tokens) => ({
    Authorization: `Bearer ${tokens[who]}`,
  });

  beforeAll(async () => {
    const make = async (
      tag: string,
      systemRole: "user" | "admin" | "admin_secretary" = "user",
    ) => {
      const email = `place-${tag}-${run}@test.com`;
      const user = await prisma.user.create({
        data: {
          email,
          username: `place_${tag}_${run}`,
          password: "pw",
          name: `Place ${tag}`,
          systemRole,
        },
      });
      return {
        id: user.id,
        token: createTestToken(user.id, email, [], systemRole),
      };
    };
    for (const [key, role] of [
      ["owner", "user"],
      ["other", "user"],
      ["admin", "admin"],
      ["secretary", "admin_secretary"],
    ] as const) {
      const u = await make(key, role);
      ids[key] = u.id;
      tokens[key] = u.token;
    }
  });

  afterAll(async () => {
    await prisma.place.deleteMany({
      where: { creatorId: { in: Object.values(ids) } },
    });
    await prisma.user.deleteMany({ where: { id: { in: Object.values(ids) } } });
  });

  const create = (body: object, who: keyof typeof tokens = "owner") =>
    request(app).post("/api/v1/places").set(as(who)).send(body);

  it("a signed-in person creates a Place and gets the full address back", async () => {
    const res = await create(home);
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({
      type: "place",
      name: home.name,
      city: "City of Tagaytay",
      state: "Cavite",
      addressLine: home.addressLine,
      notes: home.notes,
      archived: false,
    });
  });

  it("needs a signed-in account", async () => {
    const res = await request(app).post("/api/v1/places").send(home);
    expect(res.status).toBe(401);
  });

  it("refuses a Philippine city that isn't in the province", async () => {
    const res = await create({ ...home, city: "Davao City", state: "Cavite" });
    expect(res.status).toBe(400);
    expect(res.body.code ?? res.body.error?.code).toBe("PLACE_ADDRESS");
  });

  it("refuses missing fields and impossible coordinates", async () => {
    expect((await create({ ...home, addressLine: "" })).status).toBe(400);
    expect((await create({ ...home, lat: 120 })).status).toBe(400);
  });

  it("takes an address outside the Philippines as given", async () => {
    const res = await create({
      ...home,
      name: `Tokyo flat ${run}`,
      city: "Shibuya",
      state: "Tokyo",
      country: "Japan",
      lat: 35.66,
      lng: 139.7,
    });
    expect(res.status).toBe(201);
  });

  it("lists only the creator's own live Places, for reuse", async () => {
    await create({ ...home, name: `Someone else ${run}` }, "other");
    const res = await request(app).get("/api/v1/places/mine").set(as("owner"));
    expect(res.status).toBe(200);
    const names = res.body.data.map((p: { name: string }) => p.name);
    expect(names).toContain(home.name);
    expect(names).not.toContain(`Someone else ${run}`);
  });

  it("is private: another person gets not found, reviewers its public fields", async () => {
    const created = (await create({ ...home, name: `Private ${run}` })).body
      .data;
    const path = `/api/v1/places/${created.id}`;
    expect((await request(app).get(path).set(as("other"))).status).toBe(404);
    const mine = await request(app).get(path).set(as("owner"));
    expect(mine.body.data.addressLine).toBe(home.addressLine);
    // Reviewing packages takes no address (api#840).
    for (const who of ["admin", "secretary"] as const) {
      const res = await request(app).get(path).set(as(who));
      expect(res.status, who).toBe(200);
      expect(res.body.data.name, who).toBe(`Private ${run}`);
      expect(res.body.data, who).not.toHaveProperty("addressLine");
    }
  });

  it("only the creator edits, and a Philippine edit is checked too", async () => {
    const created = (await create({ ...home, name: `Edit ${run}` })).body.data;
    const path = `/api/v1/places/${created.id}`;
    expect(
      (
        await request(app)
          .patch(path)
          .set(as("other"))
          .send({ name: "Mine now" })
      ).status,
    ).toBe(404);
    const ok = await request(app)
      .patch(path)
      .set(as("owner"))
      .send({ notes: "" });
    expect(ok.status).toBe(200);
    expect(ok.body.data.notes).toBeNull();
    const bad = await request(app)
      .patch(path)
      .set(as("owner"))
      .send({ city: "Davao City" });
    expect(bad.status).toBe(400);
  });

  describe("delete (api#641)", () => {
    const made = {
      templates: [] as string[],
      events: [] as string[],
      requests: [] as string[],
      stamps: [] as string[],
      changes: [] as string[],
      bookings: [] as string[],
    };

    afterAll(async () => {
      await prisma.passportStamp.deleteMany({
        where: { id: { in: made.stamps } },
      });
      await prisma.passport.deleteMany({ where: { userId: ids.owner } });
      await prisma.booking.deleteMany({ where: { id: { in: made.bookings } } });
      await prisma.eventLocationChange.deleteMany({
        where: { id: { in: made.changes } },
      });
      await prisma.matchRequest.deleteMany({
        where: { id: { in: made.requests } },
      });
      await prisma.event.deleteMany({ where: { id: { in: made.events } } });
      await prisma.eventTemplate.deleteMany({
        where: { id: { in: made.templates } },
      });
    });

    const newPlace = async (name: string) =>
      (await create({ ...home, name: `${name} ${run}` })).body.data as {
        id: string;
      };
    const del = (id: string, who: keyof typeof tokens = "owner") =>
      request(app).delete(`/api/v1/places/${id}`).set(as(who));
    const newEvent = async (placeId?: string) => {
      const start = new Date(Date.now() + 30 * 86_400_000);
      const event = await prisma.event.create({
        data: {
          clientId: ids.owner,
          organizerId: ids.owner,
          name: `Place delete ${run}`,
          description: "Place delete test",
          eventCategory: "social",
          startAt: start,
          endAt: new Date(start.getTime() + 3_600_000),
          guestCount: 5,
          totalAmount: 0,
          placeId,
        },
      });
      made.events.push(event.id);
      return event;
    };

    it("removes an unused Place: the row, address and coordinates are gone", async () => {
      const place = await newPlace("Unused");
      expect((await del(place.id, "other")).status).toBe(404);
      const res = await del(place.id);
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({ id: place.id, removed: true });
      expect(
        await prisma.place.findUnique({ where: { id: place.id } }),
      ).toBeNull();
      expect((await del(place.id)).status).toBe(404);
    });

    it("removes an archived Place nothing uses on a second delete", async () => {
      const place = await newPlace("Archived earlier");
      await prisma.place.update({
        where: { id: place.id },
        data: { archivedAt: new Date() },
      });
      const res = await del(place.id);
      expect(res.body.data).toEqual({ id: place.id, removed: true });
      expect(
        await prisma.place.findUnique({ where: { id: place.id } }),
      ).toBeNull();
    });

    const links: [string, (placeId: string) => Promise<void>][] = [
      [
        "a package",
        async (placeId) => {
          const t = await prisma.eventTemplate.create({
            data: {
              ownerId: ids.owner,
              name: `Package ${run}`,
              description: "Place delete test",
              category: "social",
              placeId,
            },
          });
          made.templates.push(t.id);
        },
      ],
      [
        "an event",
        async (placeId) => {
          await newEvent(placeId);
        },
      ],
      [
        "a match request",
        async (placeId) => {
          const start = new Date(Date.now() + 30 * 86_400_000);
          const r = await prisma.matchRequest.create({
            data: {
              clientId: ids.owner,
              foxerId: ids.other,
              kind: "package",
              startAt: start,
              endAt: new Date(start.getTime() + 3_600_000),
              guestCount: 5,
              state: "awaiting_foxer",
              placeId,
            },
          });
          made.requests.push(r.id);
        },
      ],
      [
        "a passport stamp",
        async (placeId) => {
          const event = await newEvent();
          const booking = await prisma.booking.create({
            data: {
              eventId: event.id,
              userId: ids.owner,
              guestCount: 1,
              totalAmount: 0,
              startAt: event.startAt,
              endAt: event.endAt,
            },
          });
          made.bookings.push(booking.id);
          const passport = await prisma.passport.upsert({
            where: { userId: ids.owner },
            create: { userId: ids.owner },
            update: {},
          });
          const stamp = await prisma.passportStamp.create({
            data: {
              passportId: passport.id,
              bookingId: booking.id,
              eventId: event.id,
              eventName: event.name,
              eventDate: event.startAt,
              locationType: "place",
              locationName: "Garcia home",
              locationCity: home.city,
              xpEarned: 0,
              placeId,
            },
          });
          made.stamps.push(stamp.id);
        },
      ],
      ...(["from", "to"] as const).map(
        (side): [string, (placeId: string) => Promise<void>] => [
          `a location change ${side} it`,
          async (placeId) => {
            const event = await newEvent();
            const elsewhere = await newPlace(`Elsewhere ${side}`);
            const change = await prisma.eventLocationChange.create({
              data: {
                eventId: event.id,
                fromPlaceId: side === "from" ? placeId : elsewhere.id,
                toPlaceId: side === "to" ? placeId : elsewhere.id,
                fromSnapshot: {},
                toSnapshot: {},
                reason: "Place delete test",
                material: false,
                requestedById: ids.owner,
              },
            });
            made.changes.push(change.id);
          },
        ],
      ),
    ];

    it.each(links)(
      "archives a Place used by %s, keeping the row",
      async (_link, link) => {
        const place = await newPlace(`Used ${_link}`);
        await link(place.id);
        const res = await del(place.id);
        expect(res.status).toBe(200);
        expect(res.body.data).toMatchObject({
          id: place.id,
          archived: true,
          removed: false,
          addressLine: home.addressLine,
        });
        const row = await prisma.place.findUnique({ where: { id: place.id } });
        expect(row?.archivedAt).not.toBeNull();
        // A second delete still archives, and nothing breaks.
        expect((await del(place.id)).body.data.removed).toBe(false);
      },
    );

    it("an archived Place leaves the list and can't be edited", async () => {
      const place = await newPlace("Archived used");
      await newEvent(place.id);
      await del(place.id);
      const mine = await request(app)
        .get("/api/v1/places/mine")
        .set(as("owner"));
      expect(mine.body.data.map((p: { id: string }) => p.id)).not.toContain(
        place.id,
      );
      expect(
        (
          await request(app)
            .patch(`/api/v1/places/${place.id}`)
            .set(as("owner"))
            .send({ name: "Back" })
        ).status,
      ).toBe(409);
    });
  });

  describe("who sees the street address", () => {
    const place = {
      id: "p1",
      creatorId: "creator",
      name: "Garcia home",
      city: "City of Tagaytay",
      state: "Cavite",
      country: "Philippines",
      addressLine: "12 Mabini Street",
      lat: 14.1,
      lng: 120.9,
      notes: "Gate code",
      archivedAt: null,
    };
    const person = { userId: "someone", systemRole: "user", roleType: [] };

    it.each([
      ["the creator", { userId: "creator", systemRole: "user" }, {}],
      ["a guest", person, { guest: true }],
      ["the Event Owner", person, { eventOwner: true }],
      ["an Event Coordinator", person, { eventCoordinator: true }],
      ["a Supplier", person, { supplier: true }],
    ])("%s sees it", (_who, viewer, access) => {
      expect(canSeePlaceAddress(viewer, place, access)).toBe(true);
      expect(placeForViewer(viewer, place, access)).toHaveProperty(
        "addressLine",
      );
    });

    it.each([
      ["someone signed out", null],
      ["another signed-in person", person],
      // No role opens an address by itself (api#840).
      ["an admin", { userId: "a", systemRole: "admin" }],
      ["an admin secretary", { userId: "s", systemRole: "admin_secretary" }],
      ["an Event Foxer", { userId: "f", roleType: ["eventFoxer"] }],
    ])("%s gets name and city only", (_who, viewer) => {
      const shown = placeForViewer(viewer, place);
      expect(shown).toEqual({
        type: "place",
        id: "p1",
        name: "Garcia home",
        city: "City of Tagaytay",
        state: "Cavite",
        country: "Philippines",
      });
    });

    it("a pending guest is not a confirmed one", () => {
      expect(canSeePlaceAddress(person, place, { guest: false })).toBe(false);
    });
  });
});
