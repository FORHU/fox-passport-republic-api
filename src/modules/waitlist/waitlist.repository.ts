import { prisma, type AppTransactionClient } from "../../utils/prisma";

export default class WaitlistRepo {
  static async findActiveByUser(userId: string) {
    return prisma.waitlist.findMany({
      where: { userId },
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        templateId: true,
        createdAt: true,
        offerExpiresAt: true,
        template: {
          select: {
            id: true,
            name: true,
            description: true,
            category: true,
            targetCity: true,
            targetState: true,
            targetCountry: true,
            images: {
              where: { isPrivate: false, deletedAt: null },
              orderBy: { createdAt: "asc" },
              take: 1,
              select: { id: true, url: true, name: true, type: true },
            },
            place: {
              select: {
                id: true,
                name: true,
                city: true,
                state: true,
                country: true,
                archivedAt: true,
              },
            },
          },
        },
      },
    });
  }

  static async create(templateId: string, userId: string) {
    return prisma.waitlist.create({
      data: { templateId, userId },
      include: {
        user: { select: { id: true, name: true, email: true } },
        template: { select: { id: true, name: true } },
      },
    });
  }

  static async remove(id: string, userId: string) {
    return prisma.waitlist.deleteMany({ where: { id, userId } });
  }

  static async findByTemplate(templateId: string) {
    return prisma.waitlist.findMany({
      where: { templateId },
      include: {
        user: { select: { id: true, name: true, email: true } },
      },
      orderBy: { createdAt: "asc" },
    });
  }

  static async findEntry(templateId: string, userId: string) {
    return prisma.waitlist.findUnique({
      where: { templateId_userId: { templateId, userId } },
      include: {
        user: { select: { id: true, name: true, email: true } },
        template: { select: { id: true, name: true } },
      },
    });
  }

  static async getPosition(
    templateId: string,
    userId: string,
  ): Promise<number> {
    const entry = await prisma.waitlist.findUnique({
      where: { templateId_userId: { templateId, userId } },
    });
    if (!entry) return -1;

    const count = await prisma.waitlist.count({
      where: {
        templateId,
        createdAt: { lt: entry.createdAt },
      },
    });
    return count + 1;
  }

  static async getFirstInLine(templateId: string) {
    return prisma.waitlist.findFirst({
      where: { templateId },
      orderBy: { createdAt: "asc" },
      include: {
        user: { select: { id: true, name: true, email: true } },
      },
    });
  }

  static async countByTemplate(templateId: string) {
    return prisma.waitlist.count({ where: { templateId } });
  }

  /**
   * Spots on [templateId] held for people in line right now, leaving out
   * [exceptUserId]'s own (api#865).
   */
  static async countHeld(
    templateId: string,
    exceptUserId?: string,
    db: AppTransactionClient = prisma,
  ) {
    return db.waitlist.count({
      where: {
        templateId,
        offerExpiresAt: { gt: new Date() },
        ...(exceptUserId ? { userId: { not: exceptUserId } } : {}),
      },
    });
  }

  /** The first [take] people still only waiting in line, oldest first. */
  static async nextWaiting(
    templateId: string,
    take: number,
    db: AppTransactionClient = prisma,
  ) {
    return db.waitlist.findMany({
      where: { templateId, offerExpiresAt: null },
      orderBy: { createdAt: "asc" },
      take,
      include: { user: { select: { id: true, name: true, email: true } } },
    });
  }

  static async removeForUser(templateId: string, userId: string) {
    return prisma.waitlist.deleteMany({ where: { templateId, userId } });
  }

  static async findLapsedHolds(now: Date) {
    return prisma.waitlist.findMany({
      where: { offerExpiresAt: { lte: now } },
      select: {
        id: true,
        userId: true,
        templateId: true,
        template: { select: { name: true } },
      },
    });
  }

  /** Removes a hold that ran out; 0 when someone else got there first. */
  static async removeLapsed(id: string, now: Date) {
    return prisma.waitlist.deleteMany({
      where: { id, offerExpiresAt: { lte: now } },
    });
  }

  /** Packages with a capacity and someone still waiting in line. */
  static async templatesWithWaiting() {
    const rows = await prisma.waitlist.findMany({
      where: {
        offerExpiresAt: null,
        template: { maxAttendees: { not: null } },
      },
      distinct: ["templateId"],
      select: { templateId: true },
    });
    return rows.map((r) => r.templateId);
  }
}
