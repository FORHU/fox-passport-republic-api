import "dotenv/config";
import { PrismaClient } from "@prisma/client";
import { Pool } from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { hashPassword } from "../../src/utils/password";
import { EVENT_ORGANIZER_PERMISSIONS } from "../../src/types/permissions";
import { assertSchemaIsMigrated } from "../preflight";
import { makeApprovedCoordinator } from "./coordinator.seeder";
import { withSeedMarker } from "./seed-marker";
import {
  assertNotProductionSeed,
  assertSeedDatabaseTarget,
  seedPassword,
} from "./seed-safety";

/**
 * The Door Guests scenario: data for trying, by hand in the apps,
 *
 *  - the door team's guest list (mobile#565): scan a booking's code, see its
 *    closed guest list, then check each guest in with their own code;
 *  - the citizen's own guest list screens, open and closed;
 *  - paying a booking (api#559): one with nothing paid and one half paid, so
 *    the amount the server asks for is the rest of the total.
 *
 * Standalone and additive like the Organizer scenario: it never touches the
 * main seed's data, and running it again resets everything below to its
 * starting state (check-ins, guest lists, payments).
 *
 *   pnpm seed:door-guests
 *
 * Every account's password is the SEED_PASSWORD environment variable, like the main seed.
 */

// example.com, like the main seed: login rejects reserved endings like .test.
const DOMAIN = "example.com";

// Same rule as prisma/seed.ts: real logins with a committed password, so only
// ever write them to a local database.
const LOCAL_DB_HOSTS = new Set([
  "localhost",
  "127.0.0.1",
  "::1",
  "postgres",
  "local_postgres",
]);

function assertSafeToSeed() {
  assertNotProductionSeed("door guests scenario");
  if (process.env.ALLOW_SEED === "1") return;
  const url = process.env.DATABASE_URL;
  const env = process.env.NODE_ENV ?? "development";
  let host = "";
  try {
    host = new URL(url ?? "").hostname;
  } catch {
    // falls through to the refusal below
  }
  if (
    !url ||
    (env !== "development" && env !== "test") ||
    !LOCAL_DB_HOSTS.has(host)
  ) {
    console.error(
      "\n❌ Refusing to seed the Door Guests scenario: DATABASE_URL must be a " +
        "local database and NODE_ENV development or test.\n" +
        "   If you really mean it: ALLOW_SEED=1 pnpm seed:door-guests\n",
    );
    process.exit(1);
  }
}

assertSafeToSeed();

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const prisma = withSeedMarker(
  new PrismaClient({ adapter: new PrismaPg(pool) }),
);

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

const CAST = {
  mayor: { name: "Mila Mayor", roleType: ["venueFoxer"] },
  owner: { name: "Omar Owner", roleType: ["eventFoxer"] },
  organizer: { name: "Odette Organizer", roleType: ["providerFoxer"] },
  host: { name: "Hana Host", roleType: [] },
  ana: { name: "Ana Guest", roleType: [] },
  open: { name: "Oscar Open", roleType: [] },
  unpaid: { name: "Una Unpaid", roleType: [] },
  partial: { name: "Paolo Partial", roleType: [] },
} as const;

type CastKey = keyof typeof CAST;
const emailOf = (key: CastKey) => `door.${key}@${DOMAIN}`;

async function seedCast() {
  const password = await hashPassword(seedPassword());
  const ids = {} as Record<CastKey, string>;
  for (const key of Object.keys(CAST) as CastKey[]) {
    const { name, roleType } = CAST[key];
    const user = await prisma.user.upsert({
      where: { email: emailOf(key) },
      update: {
        name,
        roleType: [...roleType],
        password,
        isEmailVerified: true,
      },
      create: {
        email: emailOf(key),
        username: `door_test_${key}`,
        name,
        password,
        roleType: [...roleType],
        isEmailVerified: true,
        city: "Davao City",
        country: "Philippines",
      },
      select: { id: true },
    });
    // Sign-in reads the password from the Better Auth credential account,
    // not the user row: without one the login is refused.
    const account = await prisma.account.findFirst({
      where: { userId: user.id, providerId: "credential" },
      select: { id: true },
    });
    if (account) {
      await prisma.account.update({
        where: { id: account.id },
        data: { password },
      });
    } else {
      await prisma.account.create({
        data: {
          userId: user.id,
          accountId: user.id,
          providerId: "credential",
          password,
        },
      });
    }
    ids[key] = user.id;
  }
  return ids;
}

async function seedVenue(mayorId: string) {
  // Away from the Organizer scenario's Sky Hall and every other seeded venue.
  const boundary = [
    [125.63, 7.09],
    [125.632, 7.09],
    [125.632, 7.092],
    [125.63, 7.092],
    [125.63, 7.09],
  ];
  const data = {
    mayorId,
    category: "indoor",
    name: "Lantern Hall (Door Test)",
    description: "A hall for testing the door team's guest list.",
    capacity: 120,
    price: 6000,
    billingRate: "daily" as const,
    address: "2 Test Lantern Street, Buhangin",
    city: "Davao City",
    country: "Philippines",
    status: "available" as const,
    boundary,
    lat: 7.091,
    lng: 125.631,
    spaceType: ["hall"],
    amenities: ["Wi-Fi", "Sound system"],
  };
  const existing = await prisma.venue.findFirst({
    where: { mayorId, name: data.name },
    select: { id: true },
  });
  const venue = existing
    ? await prisma.venue.update({ where: { id: existing.id }, data })
    : await prisma.venue.create({ data });
  return venue.id;
}

async function upsertEvent(
  ownerId: string,
  data: {
    name: string;
    startAt: Date;
    endAt: Date;
    eventStatus: "pending" | "ongoing";
  },
) {
  const fields = {
    ...data,
    requestStatus: "approved" as const,
    clientId: ownerId,
    organizerId: ownerId,
    description: `${data.name} — seeded by the Door Guests scenario.`,
    eventCategory: "social" as const,
    guestCount: 60,
    totalAmount: 6000,
  };
  const existing = await prisma.event.findFirst({
    where: { organizerId: ownerId, name: data.name },
    select: { id: true },
  });
  const event = existing
    ? await prisma.event.update({ where: { id: existing.id }, data: fields })
    : await prisma.event.create({ data: fields });
  return event.id;
}

/** The event is held at the venue: what lets the Mayor check guests in. */
async function holdAt(
  eventId: string,
  venueId: string,
  mayorId: string,
  bookingId: string | null = null,
) {
  const where = { eventId, venueId, bookingId };
  const existing = await prisma.eventVenueTransaction.findFirst({
    where,
    select: { id: true },
  });
  const data = {
    providerId: mayorId,
    status: "approved" as const,
    agreedPrice: 6000,
    currency: "PHP",
    included: true,
  };
  if (existing) {
    await prisma.eventVenueTransaction.update({
      where: { id: existing.id },
      data,
    });
  } else {
    await prisma.eventVenueTransaction.create({ data: { ...where, ...data } });
  }
}

type Guest = {
  firstName: string;
  lastName: string;
  ticketCode: string;
  userId?: string;
  checkedIn?: boolean;
};

/** A confirmed booking for the event happening now, its guests laid anew. */
async function confirmedBooking(
  eventId: string,
  userId: string,
  ticketCode: string,
  locked: boolean,
  guests: Guest[],
  window: { startAt: Date; endAt: Date },
) {
  const data = {
    eventId,
    userId,
    guestCount: guests.length + 1,
    totalAmount: 1500 * (guests.length + 1),
    status: "confirmed" as const,
    ...window,
    checkedIn: false,
    isGuestListLocked: locked,
  };
  const booking = await prisma.booking.upsert({
    where: { ticketCode },
    update: data,
    create: { ...data, ticketCode },
    select: { id: true },
  });
  await prisma.bookingAttendee.deleteMany({ where: { bookingId: booking.id } });
  // Free the guests' codes in case an earlier run left them elsewhere.
  await prisma.bookingAttendee.deleteMany({
    where: { ticketCode: { in: guests.map((g) => g.ticketCode) } },
  });
  await prisma.bookingAttendee.createMany({
    data: guests.map((g) => ({
      bookingId: booking.id,
      userId: g.userId ?? null,
      invitedById: userId,
      firstName: g.firstName,
      lastName: g.lastName,
      inviteStatus: "accepted" as const,
      isDraft: false,
      ticketCode: g.ticketCode,
      checkedIn: g.checkedIn ?? false,
    })),
  });
  return booking.id;
}

/** A pending booking on the upcoming event, with `paid` already paid. */
async function pendingBooking(
  eventId: string,
  userId: string,
  window: { startAt: Date; endAt: Date },
  venue: { venueId: string; mayorId: string },
  paid: number,
) {
  const total = 6000;
  const data = {
    eventId,
    userId,
    guestCount: 10,
    totalAmount: total,
    status: "pending" as const,
    ...window,
    checkedIn: false,
    isGuestListLocked: false,
    stripePaymentId: null,
  };
  const existing = await prisma.booking.findFirst({
    where: { eventId, userId },
    select: { id: true },
  });
  const booking = existing
    ? await prisma.booking.update({
        where: { id: existing.id },
        data,
        select: { id: true },
      })
    : await prisma.booking.create({ data, select: { id: true } });

  // The booking's venue line: where its country (and so PHP) comes from.
  await holdAt(eventId, venue.venueId, venue.mayorId, booking.id);

  // Reset its payments: drop the invoice and everything paid against it.
  const items = await prisma.invoiceItem.findMany({
    where: { sourceType: "booking", sourceId: booking.id },
    select: { invoiceId: true },
  });
  const invoiceIds = items.map((i) => i.invoiceId);
  if (invoiceIds.length > 0) {
    await prisma.payment.deleteMany({
      where: { invoiceId: { in: invoiceIds } },
    });
    await prisma.invoice.deleteMany({ where: { id: { in: invoiceIds } } });
  }

  if (paid > 0) {
    await prisma.invoice.create({
      data: {
        payerId: userId,
        subtotalAmount: total,
        discountedSubtotal: total,
        grossAmount: total,
        currency: "PHP",
        status: "pending",
        items: {
          create: {
            amount: total,
            description: "Lantern Gala (Door Test) booking",
            sourceType: "booking",
            sourceId: booking.id,
          },
        },
        payments: {
          create: {
            amount: paid,
            method: "deposit",
            provider: "stripe",
            status: "paid",
            paidAt: new Date(),
          },
        },
      },
    });
  }
  return booking.id;
}

async function main() {
  await assertSeedDatabaseTarget(pool, "door guests scenario");
  // Stops here, before anything is written, without a SEED_PASSWORD.
  seedPassword();
  await assertSchemaIsMigrated(pool);
  console.log("Seeding the Door Guests scenario…");

  const u = await seedCast();
  await makeApprovedCoordinator(prisma, u.organizer, null);
  const venueId = await seedVenue(u.mayor);
  const now = Date.now();

  // Lantern Night is on right now, so the door can check guests in at once.
  const nightWindow = {
    startAt: new Date(now - HOUR),
    endAt: new Date(now + 4 * HOUR),
  };
  const nightId = await upsertEvent(u.owner, {
    name: "Lantern Night (Door Test)",
    ...nightWindow,
    eventStatus: "ongoing",
  });
  await holdAt(nightId, venueId, u.mayor);

  // Lantern Gala is next month: the bookings still waiting on payment.
  const galaWindow = {
    startAt: new Date(now + 30 * DAY),
    endAt: new Date(now + 30 * DAY + 5 * HOUR),
  };
  const galaId = await upsertEvent(u.owner, {
    name: "Lantern Gala (Door Test)",
    ...galaWindow,
    eventStatus: "pending",
  });
  await holdAt(galaId, venueId, u.mayor);

  // Hana's list is closed: the door sees all three names. Ben is in already.
  await confirmedBooking(
    nightId,
    u.host,
    "DOORTEST-HOST",
    true,
    [
      {
        firstName: "Ana",
        lastName: "Guest",
        ticketCode: "DOORTEST-ANA",
        userId: u.ana,
      },
      {
        firstName: "Ben",
        lastName: "Early",
        ticketCode: "DOORTEST-BEN",
        checkedIn: true,
      },
      { firstName: "Cara", lastName: "Late", ticketCode: "DOORTEST-CARA" },
    ],
    nightWindow,
  );

  // Oscar's list is still open: the door sees how many, not who, until he
  // closes it in the app.
  await confirmedBooking(
    nightId,
    u.open,
    "DOORTEST-OPEN",
    false,
    [
      { firstName: "Dina", lastName: "Friend", ticketCode: "DOORTEST-DINA" },
      { firstName: "Eli", lastName: "Friend", ticketCode: "DOORTEST-ELI" },
    ],
    nightWindow,
  );

  await pendingBooking(
    galaId,
    u.unpaid,
    galaWindow,
    { venueId, mayorId: u.mayor },
    0,
  );
  await pendingBooking(
    galaId,
    u.partial,
    galaWindow,
    { venueId, mayorId: u.mayor },
    3000,
  );

  // Odette runs Lantern Night's door with Omar.
  await prisma.appointment.deleteMany({
    where: { eventId: { in: [nightId, galaId] } },
  });
  await prisma.appointment.create({
    data: {
      kind: "organizer",
      status: "active",
      eventId: nightId,
      userId: u.organizer,
      appointedById: u.owner,
      permissions: [...EVENT_ORGANIZER_PERMISSIONS],
      respondedAt: new Date(),
    },
  });

  console.log(`
✅ Door Guests scenario ready. Every password: SEED_PASSWORD (from your environment)

Lantern Night (Door Test) is on now, at Lantern Hall (Door Test).
The door team, any of them: Space > Check-in.
  ${emailOf("owner")}      Event Owner (Event space > More > Check-in)
  ${emailOf("organizer")}  Organizer on Lantern Night (Organizer space > Check-in)
  ${emailOf("mayor")}      Mayor of Lantern Hall (Venue space > More > Check-in)

Booking codes to scan or type:
  DOORTEST-HOST   ${emailOf("host")}'s booking, list closed:
                  DOORTEST-ANA  Ana Guest (has an account: ${emailOf("ana")})
                  DOORTEST-BEN  Ben Early, already checked in
                  DOORTEST-CARA Cara Late
  DOORTEST-OPEN   ${emailOf("open")}'s booking, list still open: no names at
                  the door until he closes it (DOORTEST-DINA, DOORTEST-ELI)

Paying (api#559), Lantern Gala (Door Test), next month, total PHP 6,000:
  ${emailOf("unpaid")}   nothing paid: asked for PHP 6,000
  ${emailOf("partial")}  PHP 3,000 paid: asked for the other PHP 3,000

Run it again to put every check-in, list and payment back.
`);
}

main()
  .catch((e) => {
    console.error("Door Guests scenario failed:", e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
    await pool.end();
  });
