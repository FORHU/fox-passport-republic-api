import type { MatchRequestState, Prisma } from "@prisma/client";
import { prisma, type AppTransactionClient } from "../../utils/prisma";

/** What every read of a request returns: its parties and location. */
const VIEW_INCLUDE = {
  client: { select: { id: true, name: true, imgId: true } },
  foxer: { select: { id: true, name: true, imgId: true } },
  mayor: { select: { id: true, name: true } },
  template: { select: { id: true, name: true } },
  venue: { select: { id: true, name: true, city: true } },
  // A Place's address is private: its name and city only.
  place: { select: { id: true, name: true, city: true } },
  booking: { select: { id: true, status: true, totalAmount: true } },
} satisfies Prisma.MatchRequestInclude;

/** A step of a request, written with the change it records. */
export interface HistoryStep {
  fromState: MatchRequestState | null;
  toState: MatchRequestState;
  actorId: string | null;
  note?: string | null;
}

/** Match requests (api#525). */
export default class MatchRequestRepo {
  static readonly VIEW_INCLUDE = VIEW_INCLUDE;

  /** Creates a request and its first history step together. */
  static async create(
    data: Prisma.MatchRequestUncheckedCreateInput,
    actorId: string,
  ) {
    return prisma.matchRequest.create({
      data: {
        ...data,
        history: {
          create: { fromState: null, toState: data.state, actorId },
        },
      },
      include: VIEW_INCLUDE,
    });
  }

  static async setAgreedTotal(id: string, agreedTotal: number) {
    await prisma.matchRequest.update({ where: { id }, data: { agreedTotal } });
  }

  static async findById(id: string, tx: AppTransactionClient = prisma) {
    return tx.matchRequest.findUnique({
      where: { id: String(id) },
      include: VIEW_INCLUDE,
    });
  }

  static async findWithHistory(id: string) {
    return prisma.matchRequest.findUnique({
      where: { id: String(id) },
      include: {
        ...VIEW_INCLUDE,
        history: {
          orderBy: { createdAt: "asc" },
          select: {
            fromState: true,
            toState: true,
            actorId: true,
            note: true,
            createdAt: true,
          },
        },
      },
    });
  }

  /**
   * Moves a request on only if it is still where the caller read it
   * (`from`), and records the step. Returns false when another change got
   * there first, so two answers to one request can't both win.
   */
  static async transition(
    id: string,
    from: MatchRequestState,
    data: Prisma.MatchRequestUncheckedUpdateManyInput & {
      state: MatchRequestState;
    },
    step: Omit<HistoryStep, "fromState" | "toState">,
    tx?: AppTransactionClient,
  ): Promise<boolean> {
    const run = async (db: AppTransactionClient) => {
      const { count } = await db.matchRequest.updateMany({
        where: { id: String(id), state: from },
        data,
      });
      if (count === 0) return false;
      await db.matchRequestHistory.create({
        data: {
          matchRequestId: String(id),
          fromState: from,
          toState: data.state,
          actorId: step.actorId,
          note: step.note ?? null,
        },
      });
      return true;
    };
    return tx ? run(tx) : prisma.$transaction((t) => run(t));
  }

  /**
   * Records the Event and Booking a payment made, once: only while the
   * request is accepted and has none yet. False if another payment did.
   */
  static async attachBooking(
    id: string,
    eventId: string,
    bookingId: string,
    actorId: string,
    tx: AppTransactionClient,
  ): Promise<boolean> {
    const { count } = await tx.matchRequest.updateMany({
      where: { id: String(id), state: "accepted", bookingId: null },
      data: { eventId, bookingId },
    });
    if (count === 0) return false;
    await tx.matchRequestHistory.create({
      data: {
        matchRequestId: String(id),
        fromState: "accepted",
        toState: "accepted",
        actorId,
        note: "payment started",
      },
    });
    return true;
  }

  /**
   * The Event a paid request makes is already agreed: the Foxer (and the
   * Mayor, when asked) accepted it before the Citizen could pay.
   */
  static async approveEvent(eventId: string, tx: AppTransactionClient) {
    await tx.event.update({
      where: { id: eventId },
      data: { requestStatus: "approved" },
    });
  }

  /**
   * Confirms the venue line of a request's booking: the venue agreed to the
   * request before it could be paid. Only a line still `pending`.
   */
  static async approveVenueLine(
    bookingId: string,
    venueId: string,
    tx: AppTransactionClient,
  ) {
    await tx.eventVenueTransaction.updateMany({
      where: { bookingId, venueId, included: true, status: "pending" },
      data: { status: "approved" },
    });
  }

  static async listForClient(clientId: string) {
    return prisma.matchRequest.findMany({
      where: { clientId: String(clientId) },
      include: VIEW_INCLUDE,
      orderBy: { createdAt: "desc" },
    });
  }

  /** Requests a Foxer was asked, and requests a Mayor was asked about. */
  static async listInbox(userId: string) {
    return prisma.matchRequest.findMany({
      where: { OR: [{ foxerId: String(userId) }, { mayorId: String(userId) }] },
      include: VIEW_INCLUDE,
      orderBy: { createdAt: "desc" },
    });
  }

  /** Whether the Foxer is an approved partner of the venue. */
  static async isVenuePartner(venueId: string, foxerId: string) {
    const row = await prisma.venueEventFoxerAffiliation.findFirst({
      where: { venueId, eventFoxerId: foxerId, status: "approved" },
      select: { id: true },
    });
    return row !== null;
  }

  static async findFoxer(id: string) {
    return prisma.user.findUnique({
      where: { id: String(id) },
      select: { id: true, name: true, roleType: true },
    });
  }

  /** The sender's roles as stored, for who may send (api#608). */
  static async findSender(id: string) {
    return prisma.user.findUnique({
      where: { id: String(id) },
      select: { id: true, systemRole: true, roleType: true },
    });
  }

  static async findVenue(id: string) {
    return prisma.venue.findUnique({
      where: { id: String(id) },
      select: { id: true, name: true, status: true, mayorId: true },
    });
  }

  static async findPlace(id: string) {
    return prisma.place.findUnique({
      where: { id: String(id) },
      select: { id: true, name: true, creatorId: true, archivedAt: true },
    });
  }

  /** A package with what the request needs: owner, status and location. */
  static async findPackage(id: string) {
    return prisma.eventTemplate.findUnique({
      where: { id: String(id) },
      select: {
        id: true,
        name: true,
        ownerId: true,
        status: true,
        placeId: true,
        place: { select: { archivedAt: true } },
        templateVenues: {
          select: {
            id: true,
            venueId: true,
            venue: { select: { status: true } },
          },
        },
      },
    });
  }

  /** Waiting on a Mayor, deadline within `before`, not reminded yet. */
  static async findDueForReminder(before: Date) {
    return prisma.matchRequest.findMany({
      where: {
        state: "awaiting_mayor",
        mayorRemindedAt: null,
        mayorDeadline: { lte: before },
      },
      select: { id: true, mayorId: true, mayorDeadline: true },
    });
  }

  static async markReminded(id: string, at: Date) {
    const { count } = await prisma.matchRequest.updateMany({
      where: { id, state: "awaiting_mayor", mayorRemindedAt: null },
      data: { mayorRemindedAt: at },
    });
    return count > 0;
  }

  /** Waiting on a Mayor past the deadline. */
  static async findOverdue(now: Date) {
    return prisma.matchRequest.findMany({
      where: { state: "awaiting_mayor", mayorDeadline: { lte: now } },
      select: { id: true, clientId: true, foxerId: true, mayorId: true },
    });
  }

  /** Accepted requests whose booking was cancelled before it was paid. */
  static async findUnpaidCancelled() {
    return prisma.matchRequest.findMany({
      where: { state: "accepted", booking: { status: "cancelled" } },
      select: { id: true, clientId: true, foxerId: true },
    });
  }

  /** Accepted requests whose booking the payment has confirmed. */
  static async findPaidAccepted() {
    return prisma.matchRequest.findMany({
      where: {
        state: "accepted",
        booking: { status: { in: ["confirmed", "active", "completed"] } },
      },
      select: { id: true },
    });
  }
}
