import { prisma } from "../../utils/prisma";

export default class WaitlistRepo {
  static async findActiveByUser(userId: string) {
    return prisma.waitlist.findMany({
      where: { userId },
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        templateId: true,
        createdAt: true,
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
}
