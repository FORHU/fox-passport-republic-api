import { InviteStatus, type Prisma } from "@prisma/client";
import { isFoxer } from "../../utils/foxers";
import { prisma } from "../../utils/prisma";

/**
 * A Foxer's first message to a Citizen they have no tie with goes in as a
 * message request: it waits in the Citizen's Requests until they accept,
 * reply, decline or block. A Citizen who declined is not asked again by the
 * same Foxer for a while.
 */

/** How long a declined Foxer waits before asking the same Citizen again. */
export const REQUEST_COOLDOWN_DAYS = 30;

/** What a Foxer can send while their request waits. */
export const MESSAGES_WHILE_PENDING = 1;

const DAY = 86_400_000;

/** The event works with this Foxer: they run it, are on its team or supply it. */
function eventWith(foxerId: string): Prisma.EventWhereInput {
  return {
    OR: [
      { organizerId: foxerId },
      { appointments: { some: { userId: foxerId } } },
      { venueTransactions: { some: { providerId: foxerId } } },
      { serviceTransactions: { some: { providerId: foxerId } } },
      { assetTransactions: { some: { providerId: foxerId } } },
    ],
  };
}

/**
 * Whether the Citizen already deals with this Foxer: they booked an event the
 * Foxer works on, or the Foxer's gear or service, or are a guest at such an
 * event.
 */
export async function citizenKnowsFoxer(citizenId: string, foxerId: string) {
  const event = eventWith(foxerId);
  const ties = await Promise.all([
    prisma.booking.findFirst({
      where: { userId: citizenId, event },
      select: { id: true },
    }),
    prisma.bookingAttendee.findFirst({
      where: {
        userId: citizenId,
        inviteStatus: InviteStatus.accepted,
        booking: { event },
      },
      select: { id: true },
    }),
    prisma.serviceBooking.findFirst({
      where: { userId: citizenId, service: { ownerId: foxerId } },
      select: { id: true },
    }),
    prisma.assetBooking.findFirst({
      where: { userId: citizenId, asset: { ownerId: foxerId } },
      select: { id: true },
    }),
  ]);
  return ties.some(Boolean);
}

/**
 * Whether a new chat from `requesterId` to `otherId` starts as a request: a
 * Foxer reaching a Citizen they have no tie with. A Citizen writing to a
 * Foxer, and Foxers writing to each other, start it at once.
 */
export async function startsAsRequest(requesterId: string, otherId: string) {
  const people = await prisma.user.findMany({
    where: { id: { in: [requesterId, otherId] } },
    select: { id: true, roleType: true, systemRole: true },
  });
  const requester = people.find((p) => p.id === requesterId);
  const other = people.find((p) => p.id === otherId);
  if (!requester || !other) return false;
  if (!isFoxer(requester) || isFoxer(other)) return false;
  return !(await citizenKnowsFoxer(otherId, requesterId));
}

/** The Citizen declined this Foxer's request lately. */
export async function declinedLately(
  foxerId: string,
  citizenId: string,
  now = new Date(),
) {
  const row = await prisma.messageRequestDecline.findUnique({
    where: { foxerId_citizenId: { foxerId, citizenId } },
    select: { declinedAt: true },
  });
  return (
    !!row &&
    now.getTime() - row.declinedAt.getTime() < REQUEST_COOLDOWN_DAYS * DAY
  );
}

export function recordDecline(foxerId: string, citizenId: string) {
  return prisma.messageRequestDecline.upsert({
    where: { foxerId_citizenId: { foxerId, citizenId } },
    create: { foxerId, citizenId },
    update: { declinedAt: new Date() },
  });
}
