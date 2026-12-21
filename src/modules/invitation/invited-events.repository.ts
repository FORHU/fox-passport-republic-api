import { InvitationClaimStatus, InviteStatus, Prisma } from "@prisma/client";
import { prisma } from "../../utils/prisma";
import { ON_LIST } from "../booking/attendee.where";
import { BOOKING_VENUE, EVENT_PLACE } from "./invitation.repository";

export type InvitedWhen = "upcoming" | "past";

/** Requests still waiting, and those the booker said no to. */
const SHOWN_CLAIMS = [
  InvitationClaimStatus.pending,
  InvitationClaimStatus.declined,
];

const selectFor = (userId: string) =>
  ({
    id: true,
    userId: true,
    inviteStatus: true,
    checkedIn: true,
    respondedAt: true,
    joinedAt: true,
    claims: { where: { userId }, select: { status: true } },
    booking: {
      select: {
        id: true,
        status: true,
        startAt: true,
        endAt: true,
        user: { select: { name: true } },
        event: { select: EVENT_PLACE },
        venueTransactions: BOOKING_VENUE,
      },
    },
  }) satisfies Prisma.BookingAttendeeSelect;

export type InvitedRow = Prisma.BookingAttendeeGetPayload<{
  select: ReturnType<typeof selectFor>;
}>;

/**
 * The entries of this account on other people's bookings: its own, once they
 * were sent or answered, and before the event ends also the ones it asked for.
 * A guest still being added isn't told before the invitation goes out.
 */
function whereFor(
  userId: string,
  when: InvitedWhen,
  now: Date,
): Prisma.BookingAttendeeWhereInput {
  const own: Prisma.BookingAttendeeWhereInput = {
    userId,
    OR: [
      { invitedAt: { not: null } },
      { joinedAt: { not: null } },
      { inviteStatus: { not: InviteStatus.pending } },
    ],
  };
  // Gone once another account holds the invitation.
  const asked: Prisma.BookingAttendeeWhereInput = {
    userId: null,
    claims: { some: { userId, status: { in: SHOWN_CLAIMS } } },
  };
  return {
    ...ON_LIST,
    booking: {
      userId: { not: userId },
      endAt: when === "upcoming" ? { gt: now } : { lte: now },
    },
    ...(when === "upcoming" ? { OR: [own, asked] } : own),
  };
}

export default class InvitedEventsRepo {
  static async list(
    userId: string,
    when: InvitedWhen,
    now: Date,
    skip: number,
    take: number,
  ) {
    const where = whereFor(userId, when, now);
    const order = when === "upcoming" ? "asc" : "desc";
    const [rows, total] = await Promise.all([
      prisma.bookingAttendee.findMany({
        where,
        select: selectFor(userId),
        orderBy: [{ booking: { startAt: order } }, { id: "asc" }],
        skip,
        take,
      }),
      prisma.bookingAttendee.count({ where }),
    ]);
    return { rows, total };
  }
}
