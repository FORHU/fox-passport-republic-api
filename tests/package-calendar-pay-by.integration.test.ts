import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "../src/utils/prisma";
import { packageSupplierClosedDays } from "../src/modules/availability/package-supplier-days";
import { payByOf, withPayBy } from "../src/modules/booking/booking-pay-by";
import BookingSvc from "../src/modules/booking/booking.service";
import { bookingCache } from "../src/utils/cache-namespaces";

/**
 * api#815. The package calendar closes the days a service or gear Supplier in
 * the package can't do it, and a private package booking says by when it has
 * to be paid.
 */

const runId = Math.random().toString(36).slice(2, 9);
const DAY = 86_400_000;
const at = (key: string) => new Date(`${key}T00:00:00.000Z`);
const window = { from: new Date(), to: at("2028-12-31") };

const ids = {
  foxer: "",
  dj: "",
  gearOwner: "",
  citizen: "",
  service: "",
  gear: "",
  template: "",
  extras: [] as string[],
};
const made = {
  serviceBookings: [] as string[],
  assetBookings: [] as string[],
  blocked: [] as string[],
  events: [] as string[],
  bookings: [] as string[],
  templates: [] as string[],
};

const user = async (tag: string) =>
  (
    await prisma.user.create({
      data: { email: `cal815_${tag}_${runId}@test.com`, name: `Cal ${tag}` },
    })
  ).id;

const listing = (ownerId: string) => ({
  ownerId,
  name: `Cal815 ${runId}`,
  description: "fixture",
  price: 1000,
  billingRate: "daily" as const,
  status: "available" as const,
});

beforeAll(async () => {
  ids.foxer = await user("foxer");
  ids.dj = await user("dj");
  ids.gearOwner = await user("gear");
  ids.citizen = await user("citizen");
  ids.service = (
    await prisma.service.create({
      data: { ...listing(ids.dj), category: "dj", tags: [] },
    })
  ).id;
  ids.gear = (
    await prisma.asset.create({
      data: {
        ...listing(ids.gearOwner),
        category: "sound_system",
        quantity: 2,
      },
    })
  ).id;
  ids.template = (
    await prisma.eventTemplate.create({
      data: {
        ownerId: ids.foxer,
        name: `Cal815 template ${runId}`,
        description: "desc",
        category: "social",
        templateServices: { create: [{ serviceId: ids.service }] },
        templateAssets: { create: [{ assetId: ids.gear, quantity: 2 }] },
      },
    })
  ).id;
});

afterAll(async () => {
  await prisma.booking.deleteMany({ where: { id: { in: made.bookings } } });
  await prisma.event.deleteMany({ where: { id: { in: made.events } } });
  await prisma.serviceBooking.deleteMany({
    where: { id: { in: made.serviceBookings } },
  });
  await prisma.assetBooking.deleteMany({
    where: { id: { in: made.assetBookings } },
  });
  await prisma.foxerUnavailability.deleteMany({
    where: { id: { in: made.blocked } },
  });
  await prisma.eventTemplate.deleteMany({
    where: { id: { in: [ids.template, ...made.templates] } },
  });
  await prisma.service.deleteMany({ where: { id: ids.service } });
  await prisma.asset.deleteMany({ where: { id: ids.gear } });
  await prisma.user.deleteMany({
    where: { id: { in: [ids.foxer, ids.dj, ids.gearOwner, ids.citizen] } },
  });
});

describe("the days a package's Suppliers can't do it", () => {
  it("is empty when nobody is booked or off", async () => {
    expect(await packageSupplierClosedDays(ids.template, window)).toEqual([]);
  });

  it("closes a day the service Supplier is booked elsewhere", async () => {
    const b = await prisma.serviceBooking.create({
      data: {
        serviceId: ids.service,
        userId: ids.citizen,
        scheduledDate: at("2027-09-10"),
        location: "Makati",
        totalAmount: 1000,
      },
    });
    made.serviceBookings.push(b.id);
    const days = await packageSupplierClosedDays(ids.template, window);
    expect(days).toContain("2027-09-10");
    expect(days).not.toContain("2027-09-11");
  });

  it("does not close a day for a cancelled booking", async () => {
    const b = await prisma.serviceBooking.create({
      data: {
        serviceId: ids.service,
        userId: ids.citizen,
        scheduledDate: at("2027-09-20"),
        location: "Makati",
        totalAmount: 1000,
        status: "cancelled",
      },
    });
    made.serviceBookings.push(b.id);
    expect(await packageSupplierClosedDays(ids.template, window)).not.toContain(
      "2027-09-20",
    );
  });

  it("closes the days the service Supplier marked themselves off", async () => {
    const r = await prisma.foxerUnavailability.create({
      data: {
        userId: ids.dj,
        startDate: at("2027-10-01"),
        endDate: at("2027-10-03"),
      },
    });
    made.blocked.push(r.id);
    const days = await packageSupplierClosedDays(ids.template, window);
    expect(days).toEqual(
      expect.arrayContaining(["2027-10-01", "2027-10-02", "2027-10-03"]),
    );
    expect(days).not.toContain("2027-10-04");
  });

  it("closes a gear day only when too few units are left", async () => {
    // Two units, the package needs both: one unit out is enough to close it.
    const b = await prisma.assetBooking.create({
      data: {
        assetId: ids.gear,
        userId: ids.citizen,
        startDate: at("2027-11-05"),
        endDate: at("2027-11-06"),
        quantity: 1,
        totalAmount: 1000,
      },
    });
    made.assetBookings.push(b.id);
    const days = await packageSupplierClosedDays(ids.template, window);
    expect(days).toContain("2027-11-05");

    // Needing only one of the two leaves a unit free that day.
    await prisma.eventTemplateAsset.updateMany({
      where: { templateId: ids.template },
      data: { quantity: 1 },
    });
    expect(await packageSupplierClosedDays(ids.template, window)).not.toContain(
      "2027-11-05",
    );
    await prisma.eventTemplateAsset.updateMany({
      where: { templateId: ids.template },
      data: { quantity: 2 },
    });
  });

  it("leaves out an optional line and a Supplier who left", async () => {
    await prisma.eventTemplateService.updateMany({
      where: { templateId: ids.template },
      data: { isOptional: true },
    });
    expect(await packageSupplierClosedDays(ids.template, window)).not.toContain(
      "2027-09-10",
    );
    await prisma.eventTemplateService.updateMany({
      where: { templateId: ids.template },
      data: { isOptional: false, supplierWithdrawnAt: new Date() },
    });
    expect(await packageSupplierClosedDays(ids.template, window)).not.toContain(
      "2027-09-10",
    );
    await prisma.eventTemplateService.updateMany({
      where: { templateId: ids.template },
      data: { supplierWithdrawnAt: null },
    });
    expect(await packageSupplierClosedDays(ids.template, window)).toContain(
      "2027-09-10",
    );
  });

  it("never lists a day in the past", async () => {
    const past = new Date(Date.now() - 5 * DAY);
    const r = await prisma.foxerUnavailability.create({
      data: { userId: ids.dj, startDate: past, endDate: past },
    });
    made.blocked.push(r.id);
    const key = past.toISOString().slice(0, 10);
    expect(await packageSupplierClosedDays(ids.template, window)).not.toContain(
      key,
    );
  });
});

describe("the pay-by deadline of a private package booking", () => {
  const future = () => new Date(Date.now() + DAY);

  async function booking(over: {
    status?: "pending" | "confirmed";
    expiresAt?: Date | null;
    line?: "pending_provider_confirmation" | "approved" | null;
    included?: boolean;
    publicListing?: boolean;
  }) {
    const start = new Date(Date.now() + 30 * DAY);
    const event = await prisma.event.create({
      data: {
        clientId: ids.citizen,
        organizerId: ids.foxer,
        totalAmount: 1000,
        name: `Cal815 event ${runId}`,
        description: "desc",
        eventCategory: "social",
        guestCount: 10,
        startAt: start,
        endAt: new Date(start.getTime() + 4 * 3_600_000),
        templateId: ids.template,
      },
    });
    made.events.push(event.id);
    const b = await prisma.booking.create({
      data: {
        eventId: event.id,
        userId: ids.citizen,
        guestCount: 2,
        totalAmount: 1000,
        status: over.status ?? "pending",
        startAt: event.startAt,
        endAt: event.endAt,
        expiresAt: over.expiresAt === undefined ? future() : over.expiresAt,
      },
    });
    made.bookings.push(b.id);
    if (over.line) {
      await prisma.eventServiceTransaction.create({
        data: {
          eventId: event.id,
          bookingId: b.id,
          serviceId: ids.service,
          providerId: ids.dj,
          agreedPrice: 1000,
          status: over.line,
          included: over.included ?? true,
          ...(over.line === "pending_provider_confirmation"
            ? { confirmationDeadline: future() }
            : {}),
        },
      });
    }
    if (over.publicListing) {
      await prisma.bookingPublicListing.create({
        data: {
          bookingId: b.id,
          name: "Public",
          description: "Public",
          openSpots: 5,
          payBy: future(),
        },
      });
    }
    return prisma.booking.findUniqueOrThrow({ where: { id: b.id } });
  }

  it("is the booking's deadline once every line has answered", async () => {
    const b = await booking({ line: "approved" });
    const got = await payByOf([b]);
    expect(got.get(b.id)?.getTime()).toBe(b.expiresAt!.getTime());
  });

  it("is not shown while a Supplier is still deciding", async () => {
    const b = await booking({ line: "pending_provider_confirmation" });
    expect((await payByOf([b])).has(b.id)).toBe(false);
  });

  it("ignores a line that is not part of the booking", async () => {
    const b = await booking({
      line: "pending_provider_confirmation",
      included: false,
    });
    expect((await payByOf([b])).has(b.id)).toBe(true);
  });

  it("is not shown once it has passed", async () => {
    const b = await booking({
      line: "approved",
      expiresAt: new Date(Date.now() - 1000),
    });
    expect((await payByOf([b])).has(b.id)).toBe(false);
  });

  it("is not shown for a paid booking or one with no deadline", async () => {
    const paid = await booking({ status: "confirmed" });
    const open = await booking({ expiresAt: null });
    const got = await payByOf([paid, open]);
    expect(got.size).toBe(0);
  });

  it("is left to the public listing for a public event", async () => {
    const b = await booking({ line: "approved", publicListing: true });
    expect((await payByOf([b])).has(b.id)).toBe(false);
  });

  it("adds payBy to each booking, null where there is none", async () => {
    const yes = await booking({ line: "approved" });
    const no = await booking({ line: "pending_provider_confirmation" });
    const out = await withPayBy([yes, no]);
    expect(out.find((b) => b.id === yes.id)?.payBy).toEqual(yes.expiresAt);
    expect(out.find((b) => b.id === no.id)?.payBy).toBeNull();
  });

  it("reads a deadline cached as text", async () => {
    const b = await booking({ line: "approved" });
    const cached = {
      id: b.id,
      status: b.status,
      expiresAt: b.expiresAt!.toISOString(),
    };
    const got = await payByOf([cached]);
    expect(got.get(b.id)?.toISOString()).toBe(cached.expiresAt);
  });
});

describe("what the booking service returns", () => {
  it("the package calendar includes a Supplier's booked day", async () => {
    await bookingCache.invalidateAll();
    const out = await BookingSvc.getAvailability(ids.template);
    expect(out.bookedDates).toContain("2027-09-10");
    expect(out.bookedDates).toContain("2027-10-02");
  });

  it("the booker's booking, upcoming list and own list carry payBy", async () => {
    const start = new Date(Date.now() + 40 * DAY);
    const event = await prisma.event.create({
      data: {
        clientId: ids.citizen,
        organizerId: ids.foxer,
        totalAmount: 1000,
        name: `Cal815 view ${runId}`,
        description: "desc",
        eventCategory: "social",
        guestCount: 10,
        startAt: start,
        endAt: new Date(start.getTime() + 4 * 3_600_000),
        templateId: ids.template,
      },
    });
    made.events.push(event.id);
    const deadline = new Date(Date.now() + DAY);
    const b = await prisma.booking.create({
      data: {
        eventId: event.id,
        userId: ids.citizen,
        guestCount: 2,
        totalAmount: 1000,
        status: "pending",
        startAt: event.startAt,
        endAt: event.endAt,
        expiresAt: deadline,
      },
    });
    made.bookings.push(b.id);
    await bookingCache.invalidateAll();

    const one = await BookingSvc.getBookingForViewer(b.id, {
      userId: ids.citizen,
    });
    expect(new Date((one as { payBy: Date }).payBy).getTime()).toBe(
      deadline.getTime(),
    );

    const upcoming = await BookingSvc.getUpcomingBookings(ids.citizen);
    expect(upcoming.find((x) => x.id === b.id)?.payBy).toBeTruthy();

    const mine = await BookingSvc.getUserBookings(ids.citizen, 1, 20);
    expect(mine.bookings.find((x) => x.id === b.id)?.payBy).toBeTruthy();
  });
});
