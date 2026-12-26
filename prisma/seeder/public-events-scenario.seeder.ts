import "dotenv/config";
import { PrismaClient } from "@prisma/client";
import { Pool } from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { hashPassword } from "../../src/utils/password";
import { assertSchemaIsMigrated } from "../preflight";
import { withSeedMarker } from "./seed-marker";
import {
  assertNotProductionSeed,
  assertSeedDatabaseTarget,
  seedPassword,
} from "./seed-safety";

/**
 * The Public Events scenario: data for trying public events by hand in the
 * apps (mobile#568, #571; api#566, #578), without booking, agreeing and
 * paying through every step first.
 *
 *  - Free events to join on Home and in the list: open, almost full, full,
 *    and one a cast member already joined.
 *  - Every step of the venue owner's agreement: waiting for the owner, a
 *    package waiting for the owner and the Event Foxer, changed terms to
 *    accept, agreed and ready to pay, declined, and no answer in time.
 *
 * Needs `PUBLIC_EVENTS=true` in the API's `.env` and the app's `.env.dev`.
 * Standalone and additive like the Door Guests scenario: running it again
 * puts everything below back to its starting state.
 *
 *   pnpm seed:public-events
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
  assertNotProductionSeed("public events scenario");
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
      "\n❌ Refusing to seed the Public Events scenario: DATABASE_URL must be " +
        "a local database and NODE_ENV development or test.\n" +
        "   If you really mean it: ALLOW_SEED=1 pnpm seed:public-events\n",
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
  mayor: { name: "Mara Mayor", roleType: ["venueFoxer"] },
  foxer: { name: "Felix Foxer", roleType: ["eventFoxer"] },
  hana: { name: "Hana Host", roleType: [] },
  ivo: { name: "Ivo Host", roleType: [] },
  fay: { name: "Fay Host", roleType: [] },
  cara: { name: "Cara Waiting", roleType: [] },
  pia: { name: "Pia Package", roleType: [] },
  cole: { name: "Cole Changed", roleType: [] },
  aga: { name: "Aga Agreed", roleType: [] },
  dee: { name: "Dee Declined", roleType: [] },
  nora: { name: "Nora Noanswer", roleType: [] },
  jo: { name: "Jo Joiner", roleType: [] },
  sam: { name: "Sam Joined", roleType: [] },
} as const;

type CastKey = keyof typeof CAST;
const emailOf = (key: CastKey) => `pub.${key}@${DOMAIN}`;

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
        username: `public_test_${key}`,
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
  const data = {
    mayorId,
    category: "indoor",
    name: "Paper Lantern Hall",
    description:
      "A hall of paper lanterns and string lights, with a small stage and a garden terrace.",
    capacity: 120,
    price: 6000,
    billingRate: "daily" as const,
    address: "3 Test Paper Lantern Street, Buhangin",
    city: "Davao City",
    country: "Philippines",
    status: "available" as const,
    lat: 7.095,
    lng: 125.635,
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

async function seedPackage(foxerId: string) {
  const data = {
    ownerId: foxerId,
    name: "Lantern Party Package",
    description:
      "A lantern-lit party: the hall, the lights and a host to run the evening.",
    category: "social" as const,
  };
  const existing = await prisma.eventTemplate.findFirst({
    where: { ownerId: foxerId, name: data.name },
    select: { id: true },
  });
  const template = existing
    ? await prisma.eventTemplate.update({ where: { id: existing.id }, data })
    : await prisma.eventTemplate.create({ data });
  return template.id;
}

/** When each listed event starts, in Manila time. */
const START_HOUR: Record<string, number> = {
  "Rooftop Acoustic Night": 19,
  "Board Games Afternoon": 14,
  "Lantern Making Workshop": 15,
  "Poetry Open Mic": 19,
  "Lantern Party": 18,
  "Salsa Social": 20,
  "Sunset Picnic": 16,
  "Karaoke Night": 20,
  "Film Screening": 19,
};

type Listing = {
  name: string;
  description: string;
  openSpots: number;
  agreed?: boolean;
  payBy?: Date | null;
};

type Agreement = {
  partyId: string;
  role: "venue_owner" | "event_foxer";
  status: "pending" | "agreed" | "declined" | "countered" | "expired";
  reason?: string;
  proposedOpenSpots?: number;
  proposedNotes?: string;
};

type Joiner = { userId: string; firstName: string; ticketCode: string };

/**
 * One citizen's booking of their own event at the hall, `onDay` days from
 * now, laid anew: its venue line, public listing, agreements and joiners.
 */
async function booking(
  u: Record<CastKey, string>,
  venueId: string,
  spec: {
    host: CastKey;
    code: string;
    eventName: string;
    onDay: number;
    paid: boolean;
    templateId?: string | null;
    listing?: Listing | null;
    agreements?: Agreement[];
    joiners?: Joiner[];
  },
) {
  const now = Date.now();
  // On the day, at an hour people go out (Manila time), not at the minute the
  // seed ran (api#892).
  const day = new Date(now + spec.onDay * DAY);
  const startAt = new Date(
    Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate()) +
      ((START_HOUR[spec.eventName] ?? 18) - 8) * HOUR,
  );
  const endAt = new Date(startAt.getTime() + 5 * HOUR);
  const userId = u[spec.host];

  const eventFields = {
    name: spec.eventName,
    description: `${spec.eventName}.`,
    eventCategory: "social" as const,
    requestStatus: "approved" as const,
    eventStatus: "pending" as const,
    clientId: userId,
    organizerId: spec.templateId ? u.foxer : userId,
    templateId: spec.templateId ?? null,
    startAt,
    endAt,
    guestCount: 10,
    totalAmount: 6000,
  };
  const existingEvent = await prisma.event.findFirst({
    where: { clientId: userId, name: spec.eventName },
    select: { id: true },
  });
  const eventId = existingEvent
    ? (
        await prisma.event.update({
          where: { id: existingEvent.id },
          data: eventFields,
        })
      ).id
    : (await prisma.event.create({ data: eventFields })).id;

  const data = {
    eventId,
    userId,
    guestCount: 10,
    totalAmount: 6000,
    status: spec.paid ? ("confirmed" as const) : ("pending" as const),
    startAt,
    endAt,
    checkedIn: false,
    isGuestListLocked: false,
    stripePaymentId: null,
    expiresAt: null,
  };
  const bookingId = (
    await prisma.booking.upsert({
      where: { ticketCode: spec.code },
      update: data,
      create: { ...data, ticketCode: spec.code },
      select: { id: true },
    })
  ).id;

  // Where it's held: the venue line names the hall, its owner and PHP.
  const line = { eventId, bookingId, venueId };
  const lineData = {
    providerId: u.mayor,
    status: "approved" as const,
    agreedPrice: 6000,
    currency: "PHP",
    included: true,
  };
  const existingLine = await prisma.eventVenueTransaction.findFirst({
    where: line,
    select: { id: true },
  });
  if (existingLine) {
    await prisma.eventVenueTransaction.update({
      where: { id: existingLine.id },
      data: lineData,
    });
  } else {
    await prisma.eventVenueTransaction.create({
      data: { ...line, ...lineData },
    });
  }

  // Lay the rest anew.
  await prisma.publicEventAgreement.deleteMany({ where: { bookingId } });
  await prisma.bookingPublicListing.deleteMany({ where: { bookingId } });
  await prisma.bookingAttendee.deleteMany({ where: { bookingId } });

  if (spec.listing) {
    const { agreed, payBy, ...terms } = spec.listing;
    await prisma.bookingPublicListing.create({
      data: {
        bookingId,
        ...terms,
        agreedAt: agreed ? new Date(now) : null,
        payBy: payBy ?? null,
      },
    });
  }
  for (const a of spec.agreements ?? []) {
    const answered = a.status !== "pending";
    await prisma.publicEventAgreement.create({
      data: {
        bookingId,
        partyId: a.partyId,
        role: a.role,
        status: a.status,
        reason: a.reason ?? null,
        proposedOpenSpots: a.proposedOpenSpots ?? null,
        proposedNotes: a.proposedNotes ?? null,
        // Still open: 20 hours left to answer. Answered: just now.
        deadlineAt: new Date(now + (answered ? 0 : 20 * HOUR)),
        answeredAt: answered ? new Date(now) : null,
      },
    });
  }
  if (spec.joiners?.length) {
    await prisma.bookingAttendee.deleteMany({
      where: { ticketCode: { in: spec.joiners.map((j) => j.ticketCode) } },
    });
    await prisma.bookingAttendee.createMany({
      data: spec.joiners.map((j) => ({
        bookingId,
        userId: j.userId,
        firstName: j.firstName,
        lastName: "Joiner",
        email: null,
        inviteStatus: "accepted" as const,
        isDraft: false,
        ticketCode: j.ticketCode,
        joinedAt: new Date(now),
      })),
    });
  }
  return bookingId;
}

async function main() {
  await assertSeedDatabaseTarget(pool, "public events scenario");
  // Stops here, before anything is written, without a SEED_PASSWORD.
  seedPassword();
  await assertSchemaIsMigrated(pool);
  console.log("Seeding the Public Events scenario…");

  const u = await seedCast();
  const venueId = await seedVenue(u.mayor);
  const templateId = await seedPackage(u.foxer);
  const owner = (status: Agreement["status"], extra: Partial<Agreement> = {}) =>
    ({ partyId: u.mayor, role: "venue_owner", status, ...extra }) as Agreement;
  const terms = (name: string, openSpots: number) => ({
    name,
    description: `Come along to ${name}. Free to join.`,
    openSpots,
  });

  // Listed: paid, agreed, upcoming.
  await booking(u, venueId, {
    host: "hana",
    code: "PUBTEST-HANA",
    eventName: "Rooftop Acoustic Night",
    onDay: 8,
    paid: true,
    listing: { ...terms("Rooftop Acoustic Night", 5), agreed: true },
    agreements: [owner("agreed")],
    joiners: [{ userId: u.sam, firstName: "Sam", ticketCode: "PUBTEST-SAM" }],
  });
  await booking(u, venueId, {
    host: "ivo",
    code: "PUBTEST-IVO",
    eventName: "Board Games Afternoon",
    onDay: 9,
    paid: true,
    listing: { ...terms("Board Games Afternoon", 1), agreed: true },
    agreements: [owner("agreed")],
  });
  await booking(u, venueId, {
    host: "fay",
    code: "PUBTEST-FAY",
    eventName: "Lantern Making Workshop",
    onDay: 10,
    paid: true,
    listing: { ...terms("Lantern Making Workshop", 0), agreed: true },
    agreements: [owner("agreed")],
    joiners: [{ userId: u.jo, firstName: "Jo", ticketCode: "PUBTEST-JO" }],
  });

  // The owner's agreement, one step each.
  await booking(u, venueId, {
    host: "cara",
    code: "PUBTEST-CARA",
    eventName: "Poetry Open Mic",
    onDay: 12,
    paid: false,
    listing: terms("Poetry Open Mic", 6),
    agreements: [owner("pending")],
  });
  await booking(u, venueId, {
    host: "pia",
    code: "PUBTEST-PIA",
    eventName: "Lantern Party",
    onDay: 13,
    paid: false,
    templateId,
    listing: terms("Lantern Party", 8),
    agreements: [
      owner("agreed"),
      { partyId: u.foxer, role: "event_foxer", status: "pending" },
    ],
  });
  await booking(u, venueId, {
    host: "cole",
    code: "PUBTEST-COLE",
    eventName: "Salsa Social",
    onDay: 14,
    paid: false,
    listing: terms("Salsa Social", 6),
    agreements: [
      owner("countered", {
        proposedOpenSpots: 3,
        proposedNotes: "Side entrance only, and no glass on the rooftop.",
      }),
    ],
  });
  await booking(u, venueId, {
    host: "aga",
    code: "PUBTEST-AGA",
    eventName: "Sunset Picnic",
    onDay: 15,
    paid: false,
    listing: {
      ...terms("Sunset Picnic", 4),
      agreed: true,
      payBy: new Date(Date.now() + 20 * HOUR),
    },
    agreements: [owner("agreed")],
  });
  await booking(u, venueId, {
    host: "dee",
    code: "PUBTEST-DEE",
    eventName: "Karaoke Night",
    onDay: 16,
    paid: false,
    listing: null,
    agreements: [owner("declined", { reason: "We close early that night." })],
  });
  await booking(u, venueId, {
    host: "nora",
    code: "PUBTEST-NORA",
    eventName: "Film Screening",
    onDay: 17,
    paid: false,
    listing: null,
    agreements: [owner("expired")],
  });

  console.log(`
✅ Public Events scenario ready. Every password: SEED_PASSWORD (from your environment)
   Needs PUBLIC_EVENTS=true in the API's .env and the app's .env.dev.

Free events to join (Home > "Free events to join" > See all):
  ${emailOf("jo")}     can join Rooftop Acoustic Night (5 spots) and Board
                          Games Afternoon (1 spot); already joined the full
                          Lantern Making Workshop
  ${emailOf("sam")}    already joined Rooftop Acoustic Night (ticket shown)
  Hosts, to see who joined: ${emailOf("hana")}, ${emailOf("fay")}

The venue owner's agreement, one step each (open the booking's agreement page):
  ${emailOf("cara")}   Request sent, waiting for the owner
  ${emailOf("pia")}    Package: owner agreed, waiting for the Event Foxer
  ${emailOf("cole")}   The owner changed the terms: accept them
  ${emailOf("aga")}    Everyone agreed: pay within 20 hours
  ${emailOf("dee")}    The owner said no, with a reason
  ${emailOf("nora")}   The owner didn't answer: Book as private, Ask again,
                          Find another venue

Answering requests:
  ${emailOf("mayor")}  Venue owner of Paper Lantern Hall: Cara's request to
                          answer (agree, change terms, decline)
  ${emailOf("foxer")}  Event Foxer: Pia's package request

Run it again to put every listing, answer and joiner back.
`);
}

main()
  .catch((e) => {
    console.error("Public Events scenario failed:", e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
    await pool.end();
  });
