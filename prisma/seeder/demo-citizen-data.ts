import { PrismaClient } from "@prisma/client";

/**
 * What one citizen account needs to look lived in (api#892): people they
 * follow and who follow them, saved venues and Foxers, saved places, chats
 * with a few Foxers, and reviews on venues from other people. Idempotent:
 * every row has a fixed id, so running it again puts them back as they were.
 * It never touches the account's own bookings, so what they can still rate
 * stays unrated.
 */

export const DEMO_FOXER_EMAILS = [
  "jasmine.reyes@foxers.ph",
  "marco.santos@foxers.ph",
  "sarah.lim@foxers.ph",
  "gearfoxer@example.com",
  "host@example.com",
];
export const DEMO_FOLLOWER_EMAILS = [
  "ef-01@foxers.ph",
  "ef-02@foxers.ph",
  "ef-03@foxers.ph",
];

const ID = "seed-demo-";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

// Chats: who writes first, then the lines, oldest first. `me` is the citizen.
type Line = ["me" | "them", string];
const CHATS: Line[][] = [
  [
    ["me", "Hi! Is the hall free on the 18th? It's for my mom's 60th."],
    [
      "them",
      "Hello po! Yes, the 18th is open. How many guests are you expecting?",
    ],
    ["me", "Around 80, with a sit-down lunch."],
    [
      "them",
      "That fits. We can set round tables for 80 and a small stage for the program.",
    ],
    ["me", "Perfect. Can we visit this week?"],
    [
      "them",
      "Of course. Thursday at 3 PM works for us. Just message when you're on the way.",
    ],
  ],
  [
    ["me", "Hello, do you have a sound set for 100 guests?"],
    [
      "them",
      "Yes, two speakers, a mixer and two wireless mics. Setup is included in the rental.",
    ],
    ["me", "Great. Is delivery to Quezon City okay?"],
    [
      "them",
      "Yes po. Delivery is free within Metro Manila for bookings over ₱5,000.",
    ],
  ],
  [
    [
      "them",
      "Thanks for booking! Your day-of timeline is ready. Want me to send it?",
    ],
    ["me", "Yes please!"],
    [
      "them",
      "Sent. Guests arrive at 5, the program starts at 6. Let me know if you want to move anything.",
    ],
  ],
];

const REVIEWS: {
  rating: number;
  quality: number;
  communication: number;
  value: number;
  punctuality: number;
  comment: string;
}[] = [
  {
    rating: 5,
    quality: 5,
    communication: 5,
    value: 4,
    punctuality: 5,
    comment:
      "We held my sister's debut here. The staff set everything up before we arrived and the lighting was beautiful in the photos.",
  },
  {
    rating: 5,
    quality: 5,
    communication: 4,
    value: 5,
    punctuality: 5,
    comment:
      "Easy to book and easy to find. Parking was enough for our 120 guests and the restrooms stayed clean the whole night.",
  },
  {
    rating: 4,
    quality: 4,
    communication: 5,
    value: 4,
    punctuality: 4,
    comment:
      "Good space for a company dinner. The aircon took a while to cool the room, but the team fixed it quickly.",
  },
  {
    rating: 5,
    quality: 5,
    communication: 5,
    value: 5,
    punctuality: 5,
    comment:
      "Booked it for our reunion. The host answered every message the same day and even helped us arrange the tables.",
  },
  {
    rating: 3,
    quality: 3,
    communication: 4,
    value: 3,
    punctuality: 3,
    comment:
      "Nice place, but we started 30 minutes late because the previous event ran over. Still, the team apologised and extended our time.",
  },
  {
    rating: 4,
    quality: 5,
    communication: 4,
    value: 4,
    punctuality: 4,
    comment:
      "Lovely for a small wedding. The garden looks even better in the evening with the lights on.",
  },
];

const PLACES = [
  {
    key: "home",
    name: "Home",
    addressLine: "24 Maginhawa Street, Teachers Village East",
    city: "Quezon City",
    state: "Metro Manila",
    lat: 14.6458,
    lng: 121.0586,
    notes: "Gate is the blue one. Ring twice.",
  },
  {
    key: "office",
    name: "Office",
    addressLine: "6750 Ayala Avenue, Bel-Air",
    city: "Makati",
    state: "Metro Manila",
    lat: 14.5547,
    lng: 121.0244,
    notes: "Ask the lobby guard for the visitor pass.",
  },
];

export async function seedDemoCitizen(
  prisma: PrismaClient,
  opts: {
    email: string;
    foxerEmails?: string[];
    followerEmails?: string[];
  },
) {
  const me = await prisma.user.findUnique({
    where: { email: opts.email.toLowerCase() },
    select: { id: true },
  });
  if (!me) throw new Error(`No account for ${opts.email}.`);

  const find = async (emails: string[]) =>
    (
      await prisma.user.findMany({
        where: { email: { in: emails } },
        select: { id: true, email: true },
      })
    )
      .sort((a, b) => emails.indexOf(a.email) - emails.indexOf(b.email))
      .filter((u) => u.id !== me.id);
  const foxers = await find(opts.foxerEmails ?? DEMO_FOXER_EMAILS);
  const followers = await find(opts.followerEmails ?? DEMO_FOLLOWER_EMAILS);

  // People: the citizen follows Foxers, and some follow back.
  await prisma.follow.createMany({
    data: [
      ...foxers.map((f) => ({ followerId: me.id, followingId: f.id })),
      ...[...followers, ...foxers.slice(0, 2)].map((f) => ({
        followerId: f.id,
        followingId: me.id,
      })),
    ],
    skipDuplicates: true,
  });

  // Saved: the first venues that can be booked, and two Foxers.
  const venues = await prisma.venue.findMany({
    where: { status: "available", isSeed: true },
    orderBy: { createdAt: "asc" },
    select: { id: true },
    take: 6,
  });
  await prisma.favorite.createMany({
    data: [
      ...venues.slice(0, 4).map((v) => ({
        userId: me.id,
        entityType: "venue",
        entityId: v.id,
      })),
      ...foxers.slice(0, 2).map((f) => ({
        userId: me.id,
        entityType: "foxer",
        entityId: f.id,
      })),
    ],
    skipDuplicates: true,
  });

  // Places to book an event at.
  for (const p of PLACES) {
    const { key, ...data } = p;
    await prisma.place.upsert({
      where: { id: `${ID}place-${key}-${me.id}` },
      update: data,
      create: { id: `${ID}place-${key}-${me.id}`, creatorId: me.id, ...data },
    });
  }

  // Chats with the first Foxers. The latest line of the first one is theirs
  // and unread, so Messages shows a badge.
  const now = Date.now();
  let chats = 0;
  for (const [n, lines] of CHATS.entries()) {
    const other = foxers[n];
    if (!other) continue;
    const [userAId, userBId] =
      me.id < other.id ? [me.id, other.id] : [other.id, me.id];
    const conv = await prisma.conversation.upsert({
      where: { userAId_userBId: { userAId, userBId } },
      update: {},
      create: { userAId, userBId, initiatorId: me.id },
      select: { id: true },
    });
    let last = new Date(now);
    for (const [i, [who, content]] of lines.entries()) {
      const createdAt = new Date(
        now - (n + 1) * DAY - (lines.length - i) * 7 * 60_000 * (n + 1),
      );
      last = createdAt;
      const unread = n === 0 && i === lines.length - 1;
      await prisma.message.upsert({
        where: { id: `${ID}msg-${conv.id}-${i}` },
        update: { content, readAt: unread ? null : createdAt },
        create: {
          id: `${ID}msg-${conv.id}-${i}`,
          conversationId: conv.id,
          senderId: who === "me" ? me.id : other.id,
          content,
          createdAt,
          readAt: unread ? null : createdAt,
        },
      });
    }
    await prisma.conversation.update({
      where: { id: conv.id },
      data: { lastMessageAt: last },
    });
    chats++;
  }

  // Reviews from other people, on the first venues that can be booked.
  const reviewers = [...followers, ...foxers].slice(0, REVIEWS.length);
  const reviewable = await prisma.venue.findMany({
    where: { status: "available", isSeed: true },
    orderBy: { createdAt: "asc" },
    select: { id: true },
    take: 40,
  });
  let reviews = 0;
  for (const [i, r] of REVIEWS.entries()) {
    const by = reviewers[i];
    const venue = reviewable[i];
    if (!by || !venue) continue;
    await prisma.review.upsert({
      where: { id: `${ID}review-${i}` },
      update: { ...r, userId: by.id, entityId: venue.id },
      create: {
        id: `${ID}review-${i}`,
        userId: by.id,
        entityType: "venue",
        entityId: venue.id,
        createdAt: new Date(now - (3 + i * 4) * DAY),
        ...r,
      },
    });
    reviews++;
  }

  return {
    follows: foxers.length,
    followers: followers.length + Math.min(2, foxers.length),
    favorites: Math.min(4, venues.length) + Math.min(2, foxers.length),
    places: PLACES.length,
    chats,
    reviews,
  };
}
