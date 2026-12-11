import type { MatchQuoteStatus, Prisma } from "@prisma/client";
import { prisma, type AppTransactionClient } from "../../utils/prisma";

/** A quotation as both parties see it: its lines and what each one is. */
const QUOTE_INCLUDE = {
  lines: {
    orderBy: { kind: "asc" },
    include: {
      service: { select: { id: true, name: true } },
      asset: { select: { id: true, name: true } },
      venue: { select: { id: true, name: true } },
    },
  },
} satisfies Prisma.MatchQuoteInclude;

/** A line to store: the priced snapshot plus its listing. */
export type QuoteLineData = Omit<
  Prisma.MatchQuoteLineUncheckedCreateInput,
  "id" | "quoteId"
>;

/** Quotations of match requests (api#526). */
export default class MatchQuoteRepo {
  /** The services and gear among [ids] that belong to [ownerId]. */
  static async findOwnListings(
    ownerId: string,
    serviceIds: string[],
    assetIds: string[],
  ) {
    const [services, assets] = await Promise.all([
      serviceIds.length
        ? prisma.service.findMany({
            where: { id: { in: serviceIds }, ownerId },
            select: {
              id: true,
              status: true,
              category: true,
              name: true,
              currency: true,
            },
          })
        : [],
      assetIds.length
        ? prisma.asset.findMany({
            where: { id: { in: assetIds }, ownerId, deletedAt: null },
            select: {
              id: true,
              status: true,
              category: true,
              name: true,
              currency: true,
            },
          })
        : [],
    ]);
    return { services, assets };
  }

  /** What a quotation's venue line is priced from, and who is paid. */
  static async findVenueForQuote(id: string) {
    return prisma.venue.findUnique({
      where: { id: String(id) },
      select: {
        id: true,
        name: true,
        mayorId: true,
        country: true,
        status: true,
        category: true,
        price: true,
        billingRate: true,
        capacity: true,
        extraGuestRate: true,
      },
    });
  }

  /** A Place's country: where an own idea happens, for its currency. */
  static async findPlaceCountry(id: string) {
    return (
      await prisma.place.findUnique({
        where: { id: String(id) },
        select: { country: true },
      })
    )?.country;
  }

  /**
   * Stores a sent quotation and moves its request to `quoted`, together.
   * Returns null when the request was no longer waiting for a quotation.
   */
  static async createSent(
    data: Omit<Prisma.MatchQuoteUncheckedCreateInput, "lines" | "status">,
    lines: QuoteLineData[],
    actorId: string,
  ) {
    return prisma.$transaction(async (tx) => {
      const { count } = await tx.matchRequest.updateMany({
        where: { id: data.matchRequestId, state: "awaiting_quote" },
        data: { state: "quoted" },
      });
      if (count === 0) return null;
      await tx.matchRequestHistory.create({
        data: {
          matchRequestId: data.matchRequestId,
          fromState: "awaiting_quote",
          toState: "quoted",
          actorId,
          note: "quotation sent",
        },
      });
      return tx.matchQuote.create({
        data: { ...data, status: "sent", lines: { create: lines } },
        include: QUOTE_INCLUDE,
      });
    });
  }

  /** The quotation waiting for the Citizen, if any. */
  static async findSent(matchRequestId: string) {
    return prisma.matchQuote.findFirst({
      where: { matchRequestId: String(matchRequestId), status: "sent" },
      include: QUOTE_INCLUDE,
    });
  }

  /** The accepted quotation of a request, with its lines, for payment. */
  static async findAccepted(
    matchRequestId: string,
    tx: AppTransactionClient = prisma,
  ) {
    return tx.matchQuote.findFirst({
      where: { matchRequestId: String(matchRequestId), status: "accepted" },
      include: { lines: true },
    });
  }

  /** Every quotation of a request, newest first. */
  static async listFor(matchRequestId: string) {
    return prisma.matchQuote.findMany({
      where: { matchRequestId: String(matchRequestId) },
      orderBy: { createdAt: "desc" },
      include: QUOTE_INCLUDE,
    });
  }

  /**
   * Answers a `sent` quotation and moves its request, together: only if the
   * quotation is still `sent` and the request still `quoted`, so an answer
   * and an expiry can't both win. Returns false otherwise.
   */
  static async answer(
    quoteId: string,
    to: Exclude<MatchQuoteStatus, "sent">,
    request: { id: string; to: "accepted" | "awaiting_quote" },
    step: { actorId: string | null; note: string },
    extra: { declineReason?: string | null; at: Date },
  ): Promise<boolean> {
    return prisma
      .$transaction(async (tx) => {
        const { count } = await tx.matchQuote.updateMany({
          where: { id: String(quoteId), status: "sent" },
          data: {
            status: to,
            respondedAt: extra.at,
            ...(extra.declineReason !== undefined
              ? { declineReason: extra.declineReason }
              : {}),
          },
        });
        if (count === 0) return false;
        const moved = await tx.matchRequest.updateMany({
          where: { id: request.id, state: "quoted" },
          data: { state: request.to },
        });
        if (moved.count === 0) throw new QuoteRaceError();
        await tx.matchRequestHistory.create({
          data: {
            matchRequestId: request.id,
            fromState: "quoted",
            toState: request.to,
            actorId: step.actorId,
            note: step.note,
          },
        });
        return true;
      })
      .catch((e) => {
        if (e instanceof QuoteRaceError) return false;
        throw e;
      });
  }

  /** `sent` quotations past their 72 hours, with their parties. */
  static async findExpired(now: Date) {
    return prisma.matchQuote.findMany({
      where: { status: "sent", expiresAt: { lte: now } },
      select: {
        id: true,
        matchRequestId: true,
        matchRequest: { select: { clientId: true, foxerId: true } },
      },
    });
  }

  /** Creates an Event that no package made (a quoted request's). */
  static async createEvent(
    data: Prisma.EventUncheckedCreateInput,
    tx: AppTransactionClient,
  ) {
    return tx.event.create({ data });
  }

  /** The booking's event lines, one per quotation line, with its snapshot. */
  static async createLines(
    eventId: string,
    bookingId: string,
    lines: Prisma.MatchQuoteLineGetPayload<object>[],
    tx: AppTransactionClient,
  ) {
    for (const l of lines) {
      const base = {
        eventId,
        bookingId,
        providerId: l.providerId,
        agreedPrice: l.agreedPrice,
        category: l.category,
        commissionPct: l.commissionPct,
        commissionAmount: l.commissionAmount,
        platformFeePct: l.platformFeePct,
        platformFeeAmount: l.platformFeeAmount,
        processingFeeAmount: l.processingFeeAmount,
        status: "pending" as const,
      };
      if (l.kind === "service") {
        await tx.eventServiceTransaction.create({
          data: { ...base, serviceId: l.serviceId! },
        });
      } else if (l.kind === "asset") {
        await tx.eventAssetTransaction.create({
          data: { ...base, assetId: l.assetId!, quantity: l.quantity },
        });
      } else {
        await tx.eventVenueTransaction.create({
          data: { ...base, venueId: l.venueId! },
        });
      }
    }
  }
}

/** The request moved on under an answer: roll the answer back. */
class QuoteRaceError extends Error {}
