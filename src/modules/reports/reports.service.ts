import { prisma } from "../../utils/prisma";
import { Prisma, ReportStatus, ReportTargetType } from "@prisma/client";
import ReportsRepo from "./reports.repository";
import { AuthenticatedUser } from "../../types/auth";

export default class ReportsService {
  static async getAdminReports(
    page = 1,
    limit = 50,
    targetType?: ReportTargetType,
  ) {
    const safePage = Number.isFinite(page) ? Math.max(1, Math.floor(page)) : 1;
    const safeLimit = Number.isFinite(limit)
      ? Math.min(100, Math.max(1, Math.floor(limit)))
      : 50;
    const skip = (safePage - 1) * safeLimit;
    const where = targetType ? { targetType } : {};

    const [reports, total, counts] = await Promise.all([
      prisma.report.findMany({
        where,
        orderBy: { createdAt: "desc" },
        skip,
        take: safeLimit,
        include: {
          reporter: { select: { id: true, name: true, email: true } },
          resolvedBy: { select: { id: true, name: true } },
        },
      }),
      prisma.report.count({ where }),
      prisma.report.groupBy({
        by: ["targetType"],
        _count: { _all: true },
      }),
    ]);

    const countByType: Record<ReportTargetType, number> = {
      post: 0,
      user: 0,
      venue: 0,
      event: 0,
      message: 0,
    };
    for (const row of counts) countByType[row.targetType] = row._count._all;
    const ids = {
      post: reports
        .filter((r) => r.targetType === ReportTargetType.post)
        .map((r) => r.targetId),
      user: reports
        .filter((r) => r.targetType === ReportTargetType.user)
        .map((r) => r.targetId),
      venue: reports
        .filter((r) => r.targetType === ReportTargetType.venue)
        .map((r) => r.targetId),
      event: reports
        .filter((r) => r.targetType === ReportTargetType.event)
        .map((r) => r.targetId),
      message: reports
        .filter((r) => r.targetType === ReportTargetType.message)
        .map((r) => r.targetId),
    };
    const [posts, users, venues, events, liveMessages] = await Promise.all([
      prisma.post.findMany({
        where: { id: { in: ids.post } },
        select: { id: true, content: true, author: { select: { name: true } } },
      }),
      prisma.user.findMany({
        where: { id: { in: ids.user } },
        select: { id: true, name: true, email: true },
      }),
      prisma.venue.findMany({
        where: { id: { in: ids.venue } },
        select: { id: true, name: true, status: true },
      }),
      // A public event is reported by its booking's id (api#601).
      prisma.booking
        .findMany({
          where: { id: { in: ids.event } },
          select: {
            id: true,
            startAt: true,
            publicListing: { select: { name: true } },
            event: { select: { name: true } },
            user: { select: { id: true, name: true } },
          },
        })
        .then((rows) =>
          rows.map((b) => ({
            id: b.id,
            name: b.publicListing?.name ?? b.event.name,
            startAt: b.startAt,
            host: b.user,
            isPublic: b.publicListing !== null,
          })),
        ),
      // Only whether each reported message is still there: what it said is
      // on the report itself.
      prisma.message.findMany({
        where: { id: { in: ids.message } },
        select: { id: true },
      }),
    ]);
    const stillThere = new Set(liveMessages.map((m) => m.id));
    const byId = {
      post: new Map(posts.map((target) => [target.id, target])),
      user: new Map(users.map((target) => [target.id, target])),
      venue: new Map(venues.map((target) => [target.id, target])),
      event: new Map(events.map((target) => [target.id, target])),
    };
    const targetOf = (report: (typeof reports)[number]) =>
      report.targetType === ReportTargetType.message
        ? report.snapshot && typeof report.snapshot === "object"
          ? {
              ...(report.snapshot as Prisma.JsonObject),
              id: report.targetId,
              deleted: !stillThere.has(report.targetId),
            }
          : null
        : (byId[report.targetType].get(report.targetId) ?? null);

    return {
      rows: reports.map((report) => ({
        id: report.id,
        targetType: report.targetType,
        targetId: report.targetId,
        reason: report.reason,
        details: report.details,
        createdAt: report.createdAt,
        reporter: report.reporter,
        target: targetOf(report),
        status: report.status,
        resolvedBy: report.resolvedBy,
        resolvedAt: report.resolvedAt,
        resolutionNote: report.resolutionNote,
      })),
      pagination: {
        page: safePage,
        limit: safeLimit,
        total,
        totalPages: Math.max(1, Math.ceil(total / safeLimit)),
      },
      counts: countByType,
    };
  }

  static async fileReport(
    user: AuthenticatedUser,
    input: {
      targetType: ReportTargetType;
      targetId: string;
      reason: string;
      details?: string;
    },
  ) {
    const { targetType, targetId, reason, details } = input;
    let snapshot: Prisma.InputJsonValue | undefined;

    if (targetType === ReportTargetType.post) {
      const post = await prisma.post.findUnique({ where: { id: targetId } });
      if (!post) throw new Error("Post not found");
    } else if (targetType === ReportTargetType.venue) {
      const venue = await prisma.venue.findUnique({ where: { id: targetId } });
      if (!venue) throw new Error("Venue not found");
    } else if (targetType === ReportTargetType.event) {
      // A public event someone can see, or one they joined (api#601).
      const booking = await prisma.booking.findUnique({
        where: { id: targetId },
        select: {
          userId: true,
          publicListing: { select: { bookingId: true } },
          attendees: {
            where: { userId: user.userId, joinedAt: { not: null } },
            select: { id: true },
          },
        },
      });
      if (
        !booking ||
        (!booking.publicListing && booking.attendees.length === 0)
      ) {
        throw new Error("Event not found");
      }
      if (booking.userId === user.userId) {
        throw new Error("You cannot report your own event");
      }
    } else if (targetType === ReportTargetType.message) {
      snapshot = await snapshotOfMessage(targetId, user.userId);
    } else {
      const target = await prisma.user.findUnique({ where: { id: targetId } });
      if (!target) throw new Error("User not found");
      if (targetId === user.userId) {
        throw new Error("You cannot report yourself");
      }
    }

    return ReportsRepo.create({
      reporterId: user.userId,
      targetType,
      targetId,
      reason,
      details,
      snapshot,
    });
  }

  /**
   * Records a decision on a report — dismissed (no violation found) or
   * actioned (admin took a real moderation step against the target through
   * that target's own endpoint, e.g. PATCH /admin/venues/:id/reject). This
   * call only logs the outcome; it never touches the target itself.
   */
  static async resolveReport(
    user: AuthenticatedUser,
    reportId: string,
    input: {
      status: Extract<ReportStatus, "dismissed" | "actioned">;
      resolutionNote?: string;
    },
  ) {
    const report = await ReportsRepo.findById(reportId);
    if (!report) throw new Error("Report not found");
    if (report.status !== ReportStatus.open) {
      throw new Error("Report has already been resolved");
    }

    return ReportsRepo.resolve(reportId, {
      status: input.status,
      resolvedById: user.userId,
      resolutionNote: input.resolutionNote,
    });
  }
}

/**
 * What a reported message said and where, for the report. The reporter must
 * be in its chat (a group's participant, either side of a one-to-one, or an
 * inbox thread's guest); otherwise it answers as not found, so a report can't
 * tell anyone a message exists.
 */
async function snapshotOfMessage(messageId: string, reporterId: string) {
  const message = await prisma.message.findUnique({
    where: { id: messageId },
    select: {
      id: true,
      senderId: true,
      type: true,
      content: true,
      attachmentUrls: true,
      voiceDurationMs: true,
      createdAt: true,
      sender: { select: { name: true } },
      conversation: {
        select: {
          id: true,
          name: true,
          isGroup: true,
          userAId: true,
          userBId: true,
          guestId: true,
          bookingId: true,
          participants: {
            where: { userId: reporterId },
            select: { userId: true },
          },
        },
      },
    },
  });
  const chat = message?.conversation;
  const inChat =
    !!chat &&
    (chat.isGroup
      ? chat.participants.length > 0
      : chat.userAId === reporterId ||
        chat.userBId === reporterId ||
        chat.guestId === reporterId);
  if (!message || !chat || !inChat || message.type === "system") {
    throw new Error("Message not found");
  }
  if (message.senderId === reporterId) {
    throw new Error("You cannot report your own message");
  }
  return {
    content: message.content,
    attachmentUrls: message.attachmentUrls,
    voiceDurationMs: message.voiceDurationMs,
    sentAt: message.createdAt.toISOString(),
    sender: { id: message.senderId, name: message.sender.name },
    conversation: {
      id: chat.id,
      name: chat.name,
      isGroup: chat.isGroup,
      kind: chat.bookingId ? "event" : chat.isGroup ? "group" : "direct",
    },
  };
}
