import { FundingNeed, FundingRequestStatus, Prisma } from "@prisma/client";
import { prisma } from "../../utils/prisma";

const include = {
  requester: { select: { id: true, name: true, username: true, imgId: true } },
  event: {
    select: {
      id: true,
      name: true,
      startAt: true,
      endAt: true,
      targetCity: true,
    },
  },
  _count: { select: { proposals: true } },
} satisfies Prisma.FundingRequestInclude;

export default class FundingRequestRepo {
  /** The Event, with who owns it, or null. */
  static findEvent(eventId: string) {
    return prisma.event.findUnique({
      where: { id: eventId },
      select: { id: true, organizerId: true, startAt: true, name: true },
    });
  }

  static create(data: {
    requesterId: string;
    eventId: string;
    purpose: string;
    needs: FundingNeed;
    amountNeeded?: number;
    servicesNeeded: string[];
  }) {
    return prisma.fundingRequest.create({ data, include });
  }

  static findById(id: string) {
    return prisma.fundingRequest.findUnique({ where: { id }, include });
  }

  /** Requests still taking answers, for upcoming Events, newest first. */
  static findOpen(params: { limit: number; page: number; now: Date }) {
    const where: Prisma.FundingRequestWhereInput = {
      status: {
        in: [FundingRequestStatus.open, FundingRequestStatus.answered],
      },
      event: { startAt: { gt: params.now } },
    };
    return prisma.$transaction([
      prisma.fundingRequest.findMany({
        where,
        include,
        orderBy: { createdAt: "desc" },
        take: params.limit,
        skip: (params.page - 1) * params.limit,
      }),
      prisma.fundingRequest.count({ where }),
    ]);
  }

  static findByRequester(requesterId: string) {
    return prisma.fundingRequest.findMany({
      where: { requesterId },
      include,
      orderBy: { createdAt: "desc" },
      take: 100,
    });
  }

  /** Closes only if not already closed. Returns rows changed (0 or 1). */
  static async closeIfOpen(id: string, at: Date) {
    const { count } = await prisma.fundingRequest.updateMany({
      where: { id, status: { not: FundingRequestStatus.closed } },
      data: { status: FundingRequestStatus.closed, closedAt: at },
    });
    return count;
  }

  /** Marks a request answered the first time an Investor proposes. */
  static markAnswered(id: string) {
    return prisma.fundingRequest.updateMany({
      where: { id, status: FundingRequestStatus.open },
      data: { status: FundingRequestStatus.answered },
    });
  }
}
