import "dotenv/config";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PrismaClient } from "@prisma/client";
import { Pool } from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { hashPassword } from "../../src/utils/password";
import { FFMPEG_PATH } from "../../src/config";
import S3Svc from "../../src/modules/s3/s3.service";
import { assertSchemaIsMigrated } from "../preflight";
import { withSeedMarker } from "./seed-marker";
import {
  assertNotProductionSeed,
  assertSeedDatabaseTarget,
  seedPassword,
} from "./seed-safety";

/**
 * The voice chat scenario (api#772).
 *
 * Chats between two citizens take voice messages only (api#657), so these
 * have recordings and no typed text:
 *
 * - Ana and Ben: a running private chat, voice both ways, some unheard.
 * - Ana and Cora: a shorter private chat.
 * - Dan asked Ana to talk: a request waiting to be accepted (voice).
 * - Ana and Erin (Event Foxer): a typed chat, to compare with the others.
 * - An event group chat ("Voice Night") with Ana, Ben, Cora (the host) and Dan,
 *   voice only and free.
 * - Ana has 25 voice messages left; the others have none.
 *
 * The recordings are real short clips (ffmpeg tones) in local storage, so
 * playback works. If storage cannot be reached the messages are still made,
 * with a link that will not play, and a warning says so.
 *
 * Standalone and additive; running it again resets this scenario.
 *
 *   pnpm seed:voice-chats
 *
 * Every account's password is the SEED_PASSWORD environment variable, like the main seed.
 */

const DOMAIN = "example.com";
const GROUP_NAME = "Voice Night (Voice Chat Test)";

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
  assertNotProductionSeed("voice chats scenario");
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
      "\n❌ Refusing to seed the voice chat scenario: DATABASE_URL must be a " +
        "local database and NODE_ENV development or test.\n" +
        "   If you really mean it: ALLOW_SEED=1 pnpm seed:voice-chats\n",
    );
    process.exit(1);
  }
}

assertSafeToSeed();

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const prisma = withSeedMarker(
  new PrismaClient({ adapter: new PrismaPg(pool) }),
);

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const CAST = {
  ana: { name: "Ana Citizen", roleType: [] },
  ben: { name: "Ben Citizen", roleType: [] },
  cora: { name: "Cora Citizen", roleType: [] },
  dan: { name: "Dan Citizen", roleType: [] },
  erin: { name: "Erin Eventfoxer", roleType: ["eventFoxer"] },
} as const;

type CastKey = keyof typeof CAST;
const emailOf = (key: CastKey) => `voicechat.${key}@${DOMAIN}`;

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
        username: `voice_chat_${key}`,
        name,
        password,
        roleType: [...roleType],
        isEmailVerified: true,
        city: "Davao City",
        country: "Philippines",
      },
      select: { id: true },
    });
    // Login goes through Better Auth, which reads the password from the
    // credential Account, not from the User row.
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

/** Removes what an earlier run made, so this one starts from the same place. */
async function reset(ids: Record<CastKey, string>) {
  const people = Object.values(ids);
  await prisma.conversation.deleteMany({
    where: {
      OR: [
        { userAId: { in: people } },
        { userBId: { in: people } },
        { participants: { some: { userId: { in: people } } } },
      ],
    },
  });
  const events = await prisma.event.findMany({
    where: { clientId: ids.cora, name: GROUP_NAME },
    select: { id: true },
  });
  const eventIds = events.map((e) => e.id);
  await prisma.bookingPublicListing.deleteMany({
    where: { booking: { eventId: { in: eventIds } } },
  });
  await prisma.bookingAttendee.deleteMany({
    where: { booking: { eventId: { in: eventIds } } },
  });
  await prisma.booking.deleteMany({ where: { eventId: { in: eventIds } } });
  await prisma.event.deleteMany({ where: { id: { in: eventIds } } });
}

// ---------------------------------------------------------------- recordings

let storageWarned = false;

/** A short tone as an m4a, made with ffmpeg. Null when ffmpeg is missing. */
function makeClip(frequency: number, seconds: number): Buffer | null {
  const file = path.join(
    os.tmpdir(),
    `voice-seed-${process.pid}-${frequency}-${seconds}.m4a`,
  );
  try {
    execFileSync(
      FFMPEG_PATH,
      [
        "-y",
        "-f",
        "lavfi",
        "-i",
        `sine=frequency=${frequency}:duration=${seconds}`,
        "-c:a",
        "aac",
        "-b:a",
        "32k",
        file,
      ],
      { stdio: "ignore" },
    );
    return fs.readFileSync(file);
  } catch {
    return null;
  } finally {
    fs.rmSync(file, { force: true });
  }
}

let clipCount = 0;

/** Stores one recording for [userId] and returns the link to it. */
async function recording(userId: string, seconds = 3 + (clipCount % 5)) {
  clipCount += 1;
  const audio = makeClip(300 + clipCount * 40, seconds);
  if (audio) {
    try {
      return await S3Svc.uploadVoice(userId, audio);
    } catch (e) {
      if (!storageWarned) {
        storageWarned = true;
        console.warn(
          "⚠️  Could not store recordings (is local storage running and not full?). " +
            "Messages are made with links that will not play.\n   ",
          (e as Error).message,
        );
      }
    }
  } else if (!storageWarned) {
    storageWarned = true;
    console.warn(
      "⚠️  ffmpeg was not found, so messages are made with links that will not play.",
    );
  }
  return `https://example.invalid/voice/${userId}/${clipCount}.m4a`;
}

// -------------------------------------------------------------------- chats

type Line = {
  from: string;
  /** Minutes before now. */
  ago: number;
  /** A recording of this many seconds; or [text] for a typed message. */
  seconds?: number;
  text?: string;
  heard?: boolean;
};

async function addLines(conversationId: string, lines: Line[]) {
  let last: Date | null = null;
  for (const line of [...lines].sort((a, b) => b.ago - a.ago)) {
    const at = new Date(Date.now() - line.ago * MINUTE);
    await prisma.message.create({
      data: {
        conversationId,
        senderId: line.from,
        content: line.text ?? "",
        attachmentUrls: line.text
          ? []
          : [await recording(line.from, line.seconds)],
        createdAt: at,
        readAt: line.heard ? new Date(at.getTime() + MINUTE) : null,
      },
    });
    last = at;
  }
  await prisma.conversation.update({
    where: { id: conversationId },
    data: { lastMessageAt: last },
  });
}

async function privateChat(
  a: string,
  b: string,
  initiatorId: string,
  status: "accepted" | "pending",
  lines: Line[],
) {
  const [userAId, userBId] = a < b ? [a, b] : [b, a];
  const chat = await prisma.conversation.create({
    data: { userAId, userBId, initiatorId, status },
    select: { id: true },
  });
  await addLines(chat.id, lines);
}

async function seedEventGroup(ids: Record<CastKey, string>) {
  const startAt = new Date(Date.now() + 3 * DAY);
  const endAt = new Date(startAt.getTime() + 6 * HOUR);
  const event = await prisma.event.create({
    data: {
      clientId: ids.cora,
      organizerId: ids.cora,
      name: GROUP_NAME,
      description: "A night to try the event group chat.",
      eventCategory: "other",
      startAt,
      endAt,
      guestCount: 8,
      totalAmount: 100,
      requestStatus: "approved",
    },
    select: { id: true },
  });
  const booking = await prisma.booking.create({
    data: {
      eventId: event.id,
      userId: ids.cora,
      guestCount: 8,
      totalAmount: 100,
      status: "confirmed",
      startAt,
      endAt,
    },
    select: { id: true },
  });
  await prisma.bookingPublicListing.create({
    data: {
      bookingId: booking.id,
      name: GROUP_NAME,
      description: "Come along",
      openSpots: 4,
      agreedAt: new Date(),
    },
  });
  const members = [ids.cora, ids.ana, ids.ben, ids.dan];
  const chat = await prisma.conversation.create({
    data: {
      isGroup: true,
      name: GROUP_NAME,
      bookingId: booking.id,
      initiatorId: ids.cora,
      status: "accepted",
      participants: { create: members.map((userId) => ({ userId })) },
    },
    select: { id: true },
  });
  await addLines(chat.id, [
    { from: ids.cora, ago: 300, seconds: 6, heard: true },
    { from: ids.ana, ago: 280, seconds: 4, heard: true },
    { from: ids.ben, ago: 200, seconds: 8 },
    { from: ids.dan, ago: 45, seconds: 3 },
  ]);
}

async function main() {
  await assertSeedDatabaseTarget(pool, "voice chats scenario");
  // Stops here, before anything is written, without a SEED_PASSWORD.
  seedPassword();
  await assertSchemaIsMigrated(pool);
  const ids = await seedCast();
  await reset(ids);

  await privateChat(ids.ana, ids.ben, ids.ana, "accepted", [
    { from: ids.ana, ago: 1500, seconds: 5, heard: true },
    { from: ids.ben, ago: 1440, seconds: 7, heard: true },
    { from: ids.ana, ago: 600, seconds: 4, heard: true },
    { from: ids.ben, ago: 90, seconds: 9 },
    { from: ids.ben, ago: 85, seconds: 3 },
  ]);
  await privateChat(ids.ana, ids.cora, ids.cora, "accepted", [
    { from: ids.cora, ago: 4000, seconds: 6, heard: true },
    { from: ids.ana, ago: 3900, seconds: 5, heard: true },
  ]);
  await privateChat(ids.dan, ids.ana, ids.dan, "pending", [
    { from: ids.dan, ago: 20, seconds: 5 },
  ]);
  await privateChat(ids.ana, ids.erin, ids.ana, "accepted", [
    { from: ids.ana, ago: 800, text: "Hi Erin, can you plan a birthday?" },
    { from: ids.erin, ago: 780, text: "Of course! What date do you have?" },
  ]);
  await seedEventGroup(ids);

  // Ana can answer; the others have none left.
  for (const key of Object.keys(CAST) as CastKey[]) {
    await prisma.voiceBalance.upsert({
      where: { userId: ids[key] },
      update: { remaining: key === "ana" ? 25 : 0 },
      create: { userId: ids[key], remaining: key === "ana" ? 25 : 0 },
    });
  }

  console.log(`
✅ Voice chat scenario ready. Every password: SEED_PASSWORD (from your environment)

  voicechat.ana@${DOMAIN}    Ana, citizen (sign in as her; 25 voice messages)
    Ben        accepted chat, voice both ways, 2 unheard from Ben
    Cora       accepted chat, voice
    Dan        a request waiting to be accepted (voice)
    Erin       Event Foxer: a typed chat (compare)
    Voice Night  event group chat (Ana, Ben, Cora, Dan), voice only, free
  voicechat.ben@${DOMAIN}    Ben, citizen (no voice messages left)
  voicechat.cora@${DOMAIN}   Cora, citizen (hosts Voice Night)
  voicechat.dan@${DOMAIN}    Dan, citizen (sent Ana the request)
  voicechat.erin@${DOMAIN}   Erin, Event Foxer
`);
}

main()
  .catch((e) => {
    console.error("Voice chat scenario failed:", e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
    await pool.end();
  });
