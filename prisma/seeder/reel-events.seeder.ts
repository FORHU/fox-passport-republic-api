import "dotenv/config";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  EventCategory,
  EventTemplateStatus,
  FeedTab,
  MatchRequestStatus,
  PostType,
  PrismaClient,
  ServiceStatus,
  VenueStatus,
} from "@prisma/client";
import { Pool } from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { S3_ENDPOINT } from "../../src/config";
import { getGetObjectPresignedUrl, uploadToS3 } from "../../src/utils/s3";
import { assertLocalSeedTarget, assertSeedDatabaseTarget } from "./seed-safety";

/**
 * Reels linked to events, with those events on the Home map (api#822), to
 * try the Events booking flow on a phone without posting by hand.
 *
 * For each city below it lays:
 *  - a published, public package (event template) with coordinates and a
 *    photo, so it pins on the Home map for that city, holding a venue and
 *    two services already agreed, so it has a price and can be booked;
 *  - an upcoming event made from that package;
 *  - a 9:16 video post (`event_announcement`) linked to the event, so the
 *    reel shows the event's name and "I'm in", which opens it.
 *
 *   pnpm seed:reel-events
 *
 * Needs the main seed's accounts (pnpm seed), ffmpeg on the PATH, and the
 * local MinIO (S3_ENDPOINT); like `seed:reels` it refuses real S3, and it
 * refuses a database that is not local. On an iPhone, set
 * ASSET_HOST_OVERRIDE in the app's `.env.dev` to the computer's name so
 * `localhost` media loads. Running it again replaces its own rows
 * (`seed-reel-event-*`) and nothing else.
 */

const execFileAsync = promisify(execFile);

const SECONDS = 10;
const KEY_PREFIX = "seed/reel-events";
const ID = "seed-reel-event";
const HOUR = 60 * 60 * 1000;

type ReelEvent = {
  title: string;
  name: string;
  description: string;
  caption: string;
  category: EventCategory;
  city: string;
  province: string;
  lat: number;
  lng: number;
  /** Days from today, at 6 PM in the Philippines. */
  inDays: number;
  hours: number;
  guests: number;
  hostEmail: string;
  colors: [string, string, string];
  toneHz: number;
};

const EVENTS: ReelEvent[] = [
  {
    title: "GOLDEN HOUR",
    name: "Golden Hour Rooftop",
    description:
      "Sunset on the roof, a DJ and a grazing table. Bring your crew.",
    caption: "Golden hour on the roof this Saturday. Who's in? 🌇 #rooftop",
    category: EventCategory.social,
    city: "Pasig City",
    province: "Metro Manila",
    lat: 14.5764,
    lng: 121.0851,
    inDays: 3,
    hours: 4,
    guests: 30,
    hostEmail: "jasmine.reyes@foxers.ph",
    colors: ["0xff7a18", "0xaf002d", "0x1d1b4b"],
    toneHz: 196,
  },
  {
    title: "MIRROR BALL",
    name: "Mirror Ball Friday",
    description: "Disco classics all night under one big mirror ball.",
    caption: "Disco night, mirror ball and all. 🪩 #disco #makati",
    category: EventCategory.social,
    city: "Makati City",
    province: "Metro Manila",
    lat: 14.5547,
    lng: 121.0244,
    inDays: 5,
    hours: 5,
    guests: 60,
    hostEmail: "marco.santos@foxers.ph",
    colors: ["0x1d1b4b", "0x7b2ff7", "0xf107a3"],
    toneHz: 220,
  },
  {
    title: "FOOD CRAWL",
    name: "BGC Food Crawl",
    description: "Six stalls, one ticket, and a walk between bites.",
    caption: "Six stops, one night. Come hungry. 🍢 #foodcrawl #bgc",
    category: EventCategory.social,
    city: "Taguig City",
    province: "Metro Manila",
    lat: 14.5509,
    lng: 121.0509,
    inDays: 7,
    hours: 3,
    guests: 20,
    hostEmail: "sarah.lim@foxers.ph",
    colors: ["0xf7971e", "0xffd200", "0x8e2de2"],
    toneHz: 247,
  },
  {
    title: "ACOUSTIC GARDEN",
    name: "Acoustic Garden Night",
    description: "Unplugged sets in a garden, fairy lights and warm drinks.",
    caption: "Unplugged under the fairy lights. 🎸 #acoustic #qc",
    category: EventCategory.social,
    city: "Quezon City",
    province: "Metro Manila",
    lat: 14.6507,
    lng: 121.049,
    inDays: 9,
    hours: 4,
    guests: 40,
    hostEmail: "jasmine.reyes@foxers.ph",
    colors: ["0x134e5e", "0x71b280", "0x0b3d2e"],
    toneHz: 262,
  },
  {
    title: "SUNSET CRUISE",
    name: "Cebu Sunset Cruise",
    description: "Two hours on the water with music and the sunset.",
    caption: "Out on the water at sunset. 🚤 #cebu #sunset",
    category: EventCategory.birthday,
    city: "Cebu City",
    province: "Cebu",
    lat: 10.3157,
    lng: 123.8854,
    inDays: 4,
    hours: 3,
    guests: 25,
    hostEmail: "marco.santos@foxers.ph",
    colors: ["0x0f2027", "0x2c5364", "0x00c9ff"],
    toneHz: 294,
  },
  {
    title: "STREET PARTY",
    name: "Davao Street Party",
    description: "Live band, food trucks and the whole street dancing.",
    caption: "The whole street, one big party. 🎉 #davao",
    category: EventCategory.social,
    city: "Davao City",
    province: "Davao del Sur",
    lat: 7.0731,
    lng: 125.6128,
    inDays: 6,
    hours: 5,
    guests: 80,
    hostEmail: "sarah.lim@foxers.ph",
    colors: ["0xf12711", "0xf5af19", "0x1d1b4b"],
    toneHz: 330,
  },
];

const FONT_CANDIDATES = [
  "C:/Windows/Fonts/arialbd.ttf",
  "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
  "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
];

async function ffmpegExists(): Promise<boolean> {
  try {
    await execFileAsync("ffmpeg", ["-version"]);
    return true;
  } catch {
    return false;
  }
}

/** Some ffmpeg builds (Homebrew's, for one) leave out the text filter. */
async function canDrawText(): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync("ffmpeg", [
      "-hide_banner",
      "-filters",
    ]);
    return /\bdrawtext\b/.test(stdout);
  } catch {
    return false;
  }
}

// A font path in a filter: backslashes forward, and the drive colon escaped.
const filterPath = (p: string) => p.replace(/\\/g, "/").replace(/:/g, "\\:");

/** A 10-second 9:16 clip with its title, and a poster frame beside it. */
async function makeClip(id: string, e: ReelEvent, dir: string, font?: string) {
  const video = join(dir, `${id}.mp4`);
  const poster = join(dir, `${id}.jpg`);
  const [c0, c1, c2] = e.colors;
  const text = font
    ? `,drawtext=fontfile='${filterPath(font)}':text='${e.title}':` +
      `fontsize=64:fontcolor=white:x=(w-text_w)/2:y=h*0.42:` +
      `shadowcolor=black@0.6:shadowx=3:shadowy=3`
    : "";

  await execFileAsync("ffmpeg", [
    "-y",
    "-f",
    "lavfi",
    "-i",
    `gradients=s=720x1280:r=30:d=${SECONDS}:c0=${c0}:c1=${c1}:c2=${c2}:nb_colors=3:speed=0.04`,
    "-f",
    "lavfi",
    "-i",
    `sine=frequency=${e.toneHz}:duration=${SECONDS}`,
    "-vf",
    `format=yuv420p${text}`,
    "-af",
    "volume=0.08",
    "-c:v",
    "libx264",
    "-profile:v",
    "main",
    "-preset",
    "veryfast",
    "-crf",
    "30",
    "-g",
    "60",
    "-r",
    "30",
    "-movflags",
    "+faststart",
    "-c:a",
    "aac",
    "-b:a",
    "64k",
    "-t",
    String(SECONDS),
    video,
  ]);
  await execFileAsync("ffmpeg", [
    "-y",
    "-ss",
    "1",
    "-i",
    video,
    "-frames:v",
    "1",
    "-q:v",
    "4",
    poster,
  ]);
  return { video, poster };
}

/** 6 PM in the Philippines (UTC+8), [days] from today. */
function sixPm(days: number): Date {
  const now = new Date();
  const day = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate() + days,
  );
  return new Date(day + 10 * HOUR);
}

/**
 * What goes in a seeded package so it has a price and can be booked
 * (api#829): an available venue in its city that fits the guests (any such
 * venue when the city has none) and two available services, those in the
 * city first. Found in the database, so it works on any seeded copy.
 */
async function packageParts(prisma: PrismaClient, e: ReelEvent) {
  const town = e.city.replace(/ City$/, "");
  const inTown = { contains: town, mode: "insensitive" as const };
  const venueWhere = {
    status: VenueStatus.available,
    capacity: { gte: e.guests },
    price: { gt: 0 },
  };
  const venue =
    (await prisma.venue.findFirst({
      where: { ...venueWhere, city: inTown },
      orderBy: [{ price: "asc" }, { id: "asc" }],
      select: { id: true },
    })) ??
    (await prisma.venue.findFirst({
      where: venueWhere,
      orderBy: [{ price: "asc" }, { id: "asc" }],
      select: { id: true },
    }));
  const serviceWhere = {
    status: ServiceStatus.available,
    deletedAt: null,
    price: { gt: 0 },
  };
  const local = await prisma.service.findMany({
    where: { ...serviceWhere, city: inTown },
    orderBy: [{ price: "asc" }, { id: "asc" }],
    take: 2,
    select: { id: true },
  });
  const others =
    local.length < 2
      ? await prisma.service.findMany({
          where: { ...serviceWhere, id: { notIn: local.map((x) => x.id) } },
          orderBy: [{ price: "asc" }, { id: "asc" }],
          take: 2 - local.length,
          select: { id: true },
        })
      : [];
  return {
    venueId: venue?.id,
    serviceIds: [...local, ...others].map((x) => x.id),
  };
}

async function main() {
  assertLocalSeedTarget("the reel events seed");
  if (!S3_ENDPOINT) {
    throw new Error(
      "seed:reel-events writes to the local MinIO only, and S3_ENDPOINT is not set.",
    );
  }
  if (!(await ffmpegExists())) {
    throw new Error(
      "ffmpeg is not on the PATH. Install it (brew install ffmpeg), then run this again.",
    );
  }

  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  await assertSeedDatabaseTarget(pool, "the reel events seed");
  const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
  const dir = await mkdtemp(join(tmpdir(), "seed-reel-events-"));

  try {
    const hosts = await prisma.user.findMany({
      where: { email: { in: EVENTS.map((e) => e.hostEmail) } },
      select: { id: true, email: true },
    });
    const byEmail = new Map(hosts.map((u) => [u.email, u.id]));
    const fallback = await prisma.user.findFirst({
      where: { email: "user@example.com" },
      select: { id: true },
    });
    if (!fallback) {
      throw new Error(
        "No seeded users found. Run the main seed first (pnpm seed).",
      );
    }

    const font = (await canDrawText())
      ? FONT_CANDIDATES.find((f) => existsSync(f))
      : undefined;
    if (!font)
      console.warn(
        "No bold font or no drawtext filter in ffmpeg: the clips will have no title.",
      );

    const now = Date.now();
    for (const [i, e] of EVENTS.entries()) {
      const n = i + 1;
      const id = `${ID}-${n}`;
      const hostId = byEmail.get(e.hostEmail) ?? fallback.id;
      process.stdout.write(`${e.name} (${e.city}): making the clip... `);

      const files = await makeClip(id, e, dir, font);
      const videoKey = `${KEY_PREFIX}/${id}.mp4`;
      const posterKey = `${KEY_PREFIX}/${id}.jpg`;
      await uploadToS3({
        key: videoKey,
        body: await readFile(files.video),
        contentType: "video/mp4",
      });
      await uploadToS3({
        key: posterKey,
        body: await readFile(files.poster),
        contentType: "image/jpeg",
      });
      const videoUrl = await getGetObjectPresignedUrl({ key: videoKey });
      const posterUrl = await getGetObjectPresignedUrl({ key: posterKey });

      // The package: public and published, with a point, so it pins on the map.
      const template = {
        ownerId: hostId,
        name: e.name,
        description: e.description,
        category: e.category,
        status: EventTemplateStatus.published,
        isPublic: true,
        targetCity: e.city,
        targetState: e.province,
        lat: e.lat,
        lng: e.lng,
        maxAttendees: e.guests * 2,
      };
      await prisma.eventTemplate.upsert({
        where: { id },
        update: template,
        create: { id, ...template },
      });

      // What is in it, agreed by its Suppliers, so it has a price (api#829).
      // Fixed line ids, so a re-run updates them rather than adding more.
      const parts = await packageParts(prisma, e);
      if (!parts.venueId && parts.serviceIds.length === 0) {
        throw new Error(
          "No available venue or service to put in the packages. Run the main seed first (pnpm seed).",
        );
      }
      const agreed = {
        matched: true,
        matchedAt: new Date(now),
        matchRequestStatus: MatchRequestStatus.accepted,
        respondedAt: new Date(now),
      };
      if (parts.venueId) {
        const line = { templateId: id, venueId: parts.venueId, ...agreed };
        await prisma.eventTemplateVenue.upsert({
          where: { id: `${id}-venue` },
          update: line,
          create: { id: `${id}-venue`, ...line },
        });
      }
      for (const [k, serviceId] of parts.serviceIds.entries()) {
        const lineId = `${id}-service-${k + 1}`;
        const line = { templateId: id, serviceId, ...agreed };
        await prisma.eventTemplateService.upsert({
          where: { id: lineId },
          update: line,
          create: { id: lineId, ...line },
        });
      }
      const image = {
        url: posterUrl,
        name: `${id}.jpg`,
        type: "image/jpeg",
        uploadedBy: hostId,
        templateId: id,
      };
      await prisma.file.upsert({
        where: { id },
        update: image,
        create: { id, ...image },
      });

      // An upcoming event made from it, for the reel to point at.
      const startAt = sixPm(e.inDays);
      const event = {
        clientId: hostId,
        organizerId: hostId,
        templateId: id,
        name: e.name,
        description: e.description,
        eventCategory: e.category,
        requestStatus: "approved" as const,
        eventStatus: "pending" as const,
        startAt,
        endAt: new Date(startAt.getTime() + e.hours * HOUR),
        guestCount: e.guests,
        totalAmount: 0,
        targetCity: e.city,
        targetState: e.province,
      };
      await prisma.event.upsert({
        where: { id },
        update: event,
        create: { id, ...event },
      });

      // The reel, linked to the event. Replaced each run, with its likes
      // and comments, so it sits near the top of the feed again.
      await prisma.post.deleteMany({ where: { id } });
      await prisma.post.create({
        data: {
          id,
          authorId: hostId,
          type: PostType.event_announcement,
          tab: FeedTab.community,
          content: e.caption,
          mediaUrls: [videoUrl],
          eventId: id,
          locationCity: e.city,
          locationProvince: e.province,
          locationCountry: "PH",
          likesCount: 0,
          commentsCount: 0,
          createdAt: new Date(now - i * 5 * 60_000),
        },
      });
      console.log(`posted, on the map, on ${startAt.toDateString()}.`);
    }

    console.log(
      `\nSeeded ${EVENTS.length} reels with events. Open the Republic and switch to ` +
        "Reels, or open Home's map and pick one of these cities: " +
        [...new Set(EVENTS.map((e) => e.city))].join(", ") +
        ".\nOn a phone, local media needs ASSET_HOST_OVERRIDE (iPhone) or " +
        "adb reverse tcp:9000 tcp:9000 (Android).",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
    await prisma.$disconnect();
    await pool.end();
  }
}

main().catch((e) => {
  console.error(
    "Seeding reel events failed:",
    e instanceof Error ? e.message : e,
  );
  process.exit(1);
});
