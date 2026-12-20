import {
  AppointmentKind,
  AppointmentStatus,
  BookingStatus,
  InviteStatus,
} from "@prisma/client";
import { prisma, type AppTransactionClient } from "../../utils/prisma";

/**
 * Bookings that give a place at the event. Checking in turns one `completed`,
 * so that has to count or guests lose the address at the door.
 */
export const QUALIFYING: BookingStatus[] = [
  BookingStatus.confirmed,
  BookingStatus.active,
  BookingStatus.completed,
];

/** Reads for the address rule (api#840): what it decides from, and grants. */
export default class PlaceAccessRepo {
  /** Events with their Place, and what `userId` is on each of them. */
  static async findEvents(eventIds: string[], userId: string) {
    const approvedLine = {
      where: { providerId: userId, status: "approved" as const },
      take: 1,
      select: { id: true },
    };
    const rows = await prisma.event.findMany({
      where: { id: { in: eventIds } },
      select: {
        id: true,
        organizerId: true,
        eventStatus: true,
        endAt: true,
        place: true,
        bookings: {
          where: {
            status: { in: QUALIFYING },
            OR: [
              { userId },
              // Accepted and bound to this account; joining a public event
              // writes both at once.
              {
                attendees: {
                  some: { userId, inviteStatus: InviteStatus.accepted },
                },
              },
            ],
          },
          take: 1,
          select: { id: true },
        },
        assetTransactions: approvedLine,
        serviceTransactions: approvedLine,
        venueTransactions: approvedLine,
        appointments: {
          where: {
            userId,
            status: AppointmentStatus.active,
            kind: AppointmentKind.organizer,
          },
          take: 1,
          select: { id: true },
        },
      },
    });
    return rows.map((e) => ({
      id: e.id,
      place: e.place,
      facts: {
        eventStatus: e.eventStatus,
        endAt: e.endAt,
        isOrganizer: e.organizerId === userId,
        isCoordinator: e.appointments.length > 0,
        hasApprovedLine:
          e.assetTransactions.length +
            e.serviceTransactions.length +
            e.venueTransactions.length >
          0,
        hasPlace: e.bookings.length > 0,
      },
    }));
  }

  static async findCreators(placeIds: string[]) {
    return prisma.place.findMany({
      where: { id: { in: placeIds } },
      select: { id: true, creatorId: true },
    });
  }

  /** The admin's grant on this Place that still runs, with their role now. */
  static async findLiveGrant(adminId: string, placeId: string, now: Date) {
    return prisma.placeAddressGrant.findFirst({
      where: { adminId, placeId, revokedAt: null, expiresAt: { gt: now } },
      orderBy: { expiresAt: "desc" },
      select: {
        id: true,
        reference: true,
        expiresAt: true,
        admin: { select: { systemRole: true } },
      },
    });
  }

  static async findSystemRole(userId: string) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { systemRole: true },
    });
    return user?.systemRole ?? null;
  }

  static async createGrant(
    data: {
      placeId: string;
      adminId: string;
      purpose: string;
      reference: string;
      createdAt: Date;
      expiresAt: Date;
    },
    tx: AppTransactionClient,
  ) {
    return tx.placeAddressGrant.create({
      data,
      select: {
        id: true,
        placeId: true,
        purpose: true,
        reference: true,
        createdAt: true,
        expiresAt: true,
      },
    });
  }

  static transaction<T>(fn: (tx: AppTransactionClient) => Promise<T>) {
    return prisma.$transaction(fn);
  }
}
