import type { Prisma } from "@prisma/client";
import { prisma } from "../../utils/prisma";

/** Places (api#518). */
export default class PlaceRepo {
  static async create(data: Prisma.PlaceUncheckedCreateInput) {
    return prisma.place.create({ data });
  }

  static async findById(id: string) {
    return prisma.place.findUnique({ where: { id: String(id) } });
  }

  /** The creator's own Places that aren't archived, newest first. */
  static async listByCreator(creatorId: string) {
    return prisma.place.findMany({
      where: { creatorId: String(creatorId), archivedAt: null },
      orderBy: { updatedAt: "desc" },
    });
  }

  /** How many packages and events are held at this creator's Places. */
  static async countUsesByCreator(creatorId: string) {
    const place = { creatorId: String(creatorId) };
    const [templates, events, changes] = await Promise.all([
      prisma.eventTemplate.count({ where: { place } }),
      prisma.event.count({ where: { place } }),
      prisma.eventLocationChange.count({
        where: { OR: [{ fromPlace: place }, { toPlace: place }] },
      }),
    ]);
    return { templates, events, changes };
  }

  /** Whether a guest's booking at an event held here is confirmed. */
  static async hasConfirmedBookings(placeId: string) {
    const count = await prisma.booking.count({
      where: {
        event: { placeId: String(placeId) },
        status: { in: ["confirmed", "active", "completed"] },
      },
    });
    return count > 0;
  }

  /**
   * How many records point at this Place: packages, events, match requests,
   * passport stamps and location changes (from or to). All of them are
   * `onDelete: Restrict`, so any one keeps the row (api#641).
   */
  static async countUses(placeId: string) {
    const id = String(placeId);
    const [templates, events, matchRequests, stamps, changes] =
      await Promise.all([
        prisma.eventTemplate.count({ where: { placeId: id } }),
        prisma.event.count({ where: { placeId: id } }),
        prisma.matchRequest.count({ where: { placeId: id } }),
        prisma.passportStamp.count({ where: { placeId: id } }),
        prisma.eventLocationChange.count({
          where: { OR: [{ fromPlaceId: id }, { toPlaceId: id }] },
        }),
      ]);
    return templates + events + matchRequests + stamps + changes;
  }

  /**
   * Deletes the row. Returns false instead when the database refuses because
   * a record points at it (`P2003`), for example one written since
   * `countUses` was read: the caller archives instead (api#641).
   */
  static async deleteIfUnused(id: string) {
    try {
      await prisma.place.delete({ where: { id: String(id) } });
      return true;
    } catch (e) {
      if ((e as { code?: string } | null)?.code === "P2003") return false;
      throw e;
    }
  }

  static async update(id: string, data: Prisma.PlaceUncheckedUpdateInput) {
    return prisma.place.update({ where: { id: String(id) }, data });
  }
}
