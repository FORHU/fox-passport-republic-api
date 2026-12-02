import type { MatchRequestKind, MatchRequestState } from "@prisma/client";
import { badRequest, conflict, notFound } from "../../utils/errors";
import { prisma } from "../../utils/prisma";
import { bookingCache, eventTemplateCache } from "../../utils/cache-namespaces";
import MatchRequestRepo from "./match-request.repository";
import EventRequestSvc from "../event-request/event-request.service";
import EventTransactionSvc from "../event-transaction/event-transaction.service";
import BookingRepo from "../booking/booking.repository";
import PaymentSvc from "../payment/payment.service";
import NotificationSvc from "../notifications/user-notification.service";
import { hasLivePlace, venueRequired } from "../event-template/package-venue";

/**
 * Match requests (api#525, epic api#517; decisions B11 and B12).
 *
 * A Citizen asks a Foxer for an experience. Nothing is booked or charged
 * until the request is agreed and the Citizen pays:
 *
 *   submit → [Mayor, 72 hours] → Foxer → accepted → pay → paid
 *
 * The Mayor is asked first when the request's Venue belongs to a Mayor who
 * isn't the Foxer or the Foxer's approved partner. Declined, expired and
 * cancelled requests end there, with nothing to refund. A request without a
 * package is priced by a quotation (api#526) before it can be accepted.
 *
 * This is the new flow; the legacy `POST /v1/matches` stays as it is until
 * the web and mobile apps move here (phase 6).
 */

export const MAYOR_WINDOW_MS = 72 * 60 * 60 * 1000;
/** The Mayor is reminded once, when this much time is left. */
export const MAYOR_REMIND_BEFORE_MS = 24 * 60 * 60 * 1000;
/** A request without an end is booked for four hours, as before. */
const DEFAULT_LENGTH_MS = 4 * 60 * 60 * 1000;

export const MATCH_REQUEST_STATE_CHANGED = "MATCH_REQUEST_STATE_CHANGED";
/** Final states: nothing moves a request out of these. */
const FINAL: readonly MatchRequestState[] = [
  "paid",
  "declined",
  "expired",
  "cancelled",
];
const PAID_BOOKING = ["confirmed", "active", "completed"];
const LINK = "/user/passport";

export interface SubmitInput {
  foxerId: string;
  kind: MatchRequestKind;
  templateId?: string;
  venueId?: string;
  placeId?: string;
  startAt: Date;
  endAt?: Date;
  guestCount: number;
  note?: string;
}

type View = NonNullable<Awaited<ReturnType<typeof MatchRequestRepo.findById>>>;

/** A request as its parties see it: `paid` as soon as the payment confirmed. */
const present = <T extends View>(r: T) =>
  r.state === "accepted" && r.booking && PAID_BOOKING.includes(r.booking.status)
    ? { ...r, state: "paid" as const }
    : r;

/**
 * Tells someone about a step. Never fails the step: it has already been
 * saved, and answering 500 would tell the caller it wasn't.
 */
const notify = async (
  userId: string | null | undefined,
  title: string,
  message: string,
  matchRequestId: string,
) => {
  if (!userId) return;
  try {
    await NotificationSvc.create({
      userId,
      type: MATCH_REQUEST_STATE_CHANGED,
      title,
      message,
      metadata: { link: LINK, matchRequestId },
    });
  } catch (e) {
    console.error("Match request notification failed", matchRequestId, e);
  }
};

export default class MatchRequestSvc {
  /** Where the request is held and whether a Mayor must answer first. */
  private static async resolveLocation(clientId: string, input: SubmitInput) {
    const has = (v?: string) => v !== undefined && v !== null && v !== "";

    if (input.kind === "package") {
      if (!has(input.templateId))
        throw badRequest("Choose one of the Foxer's packages.");
      if (has(input.venueId) || has(input.placeId))
        throw badRequest("A package request takes its package's location.");
      const pkg = await MatchRequestRepo.findPackage(input.templateId!);
      // Picked by id only: never by name, never another package instead.
      if (!pkg || pkg.ownerId !== input.foxerId) throw notFound("Package");
      if (pkg.status !== "published")
        throw conflict("This package isn't open for booking.", "NOT_BOOKABLE");
      const line = pkg.templateVenues.find(
        (l) => l.venueId !== null && l.venue?.status === "available",
      );
      if (line) return { templateId: pkg.id, venueId: line.venueId! };
      if (pkg.placeId && hasLivePlace(pkg.place))
        return { templateId: pkg.id, placeId: pkg.placeId };
      throw venueRequired(
        "This package has no venue or place yet, so it can't be requested.",
      );
    }

    if (has(input.templateId))
      throw badRequest("Only a package request names a package.");

    if (input.kind === "venue") {
      if (has(input.placeId))
        throw badRequest("A venue request is held at a venue, not a place.");
      if (!has(input.venueId)) throw venueRequired("Choose a venue.");
      const venue = await MatchRequestRepo.findVenue(input.venueId!);
      if (!venue) throw notFound("Venue");
      if (venue.status !== "available")
        throw conflict("This venue isn't taking bookings.", "NOT_BOOKABLE");
      return { venueId: venue.id };
    }

    // own_idea: at one of the Citizen's own Places.
    if (has(input.venueId))
      throw badRequest("Your own idea is held at one of your places.");
    if (!has(input.placeId)) throw venueRequired("Choose one of your places.");
    const place = await MatchRequestRepo.findPlace(input.placeId!);
    if (!place || place.creatorId !== clientId) throw notFound("Place");
    if (!hasLivePlace(place))
      throw conflict("This place is archived.", "PLACE_ARCHIVED");
    return { placeId: place.id };
  }

  /** The Mayor to ask, or null when the Foxer may book the venue directly. */
  private static async mayorToAsk(
    venueId: string | undefined,
    foxerId: string,
    clientId: string,
  ) {
    if (!venueId) return null;
    const venue = await MatchRequestRepo.findVenue(venueId);
    // The Foxer's own venue, or the Citizen's: nobody else to ask.
    if (!venue || venue.mayorId === foxerId || venue.mayorId === clientId)
      return null;
    if (await MatchRequestRepo.isVenuePartner(venueId, foxerId)) return null;
    return venue.mayorId;
  }

  static async submit(clientId: string, input: SubmitInput, now = new Date()) {
    if (input.foxerId === clientId)
      throw badRequest("You can't send a match request to yourself.");
    const foxer = await MatchRequestRepo.findFoxer(input.foxerId);
    if (!foxer) throw notFound("Foxer");

    const endAt =
      input.endAt ?? new Date(input.startAt.getTime() + DEFAULT_LENGTH_MS);
    if (input.startAt <= now) throw badRequest("Choose a date in the future.");
    if (endAt <= input.startAt)
      throw badRequest("The end must be after the start.");

    const location = await this.resolveLocation(clientId, input);
    const mayorId = await this.mayorToAsk(
      location.venueId,
      input.foxerId,
      clientId,
    );
    const state: MatchRequestState = mayorId
      ? "awaiting_mayor"
      : "awaiting_foxer";

    const request = await MatchRequestRepo.create(
      {
        clientId,
        foxerId: input.foxerId,
        kind: input.kind,
        templateId: location.templateId ?? null,
        venueId: location.venueId ?? null,
        placeId: location.placeId ?? null,
        startAt: input.startAt,
        endAt,
        guestCount: input.guestCount,
        note: input.note ?? null,
        state,
        mayorId,
        mayorDeadline: mayorId
          ? new Date(now.getTime() + MAYOR_WINDOW_MS)
          : null,
      },
      clientId,
    );

    if (mayorId) {
      await notify(
        mayorId,
        "A match request needs your venue",
        `A Citizen asked ${foxer.name} for an experience at ${request.venue?.name ?? "your venue"}. Please answer within 72 hours.`,
        request.id,
      );
    } else {
      await notify(
        input.foxerId,
        "New match request",
        `${request.client.name} sent you a match request. Review it and answer.`,
        request.id,
      );
    }
    return request;
  }

  /** A request, to its Citizen, Foxer or Mayor only; with its history. */
  static async get(id: string, userId: string) {
    const r = await MatchRequestRepo.findWithHistory(id);
    if (!r || ![r.clientId, r.foxerId, r.mayorId].includes(userId))
      throw notFound("Match request");
    return present(r);
  }

  static async listMine(clientId: string) {
    return (await MatchRequestRepo.listForClient(clientId)).map(present);
  }

  static async listInbox(userId: string) {
    return (await MatchRequestRepo.listInbox(userId)).map(present);
  }

  /** Loads a request for a step, refusing anyone it isn't for. */
  private static async load(
    id: string,
    userId: string,
    as: "client" | "foxer" | "mayor",
  ) {
    const r = await MatchRequestRepo.findById(id);
    const owner =
      as === "client" ? r?.clientId : as === "foxer" ? r?.foxerId : r?.mayorId;
    if (!r || owner !== userId) throw notFound("Match request");
    return r;
  }

  private static async move(
    id: string,
    from: MatchRequestState,
    to: MatchRequestState,
    actorId: string | null,
    extra: { declineReason?: string | null; note?: string | null } = {},
  ) {
    const moved = await MatchRequestRepo.transition(
      id,
      from,
      {
        state: to,
        ...(extra.declineReason !== undefined
          ? { declineReason: extra.declineReason }
          : {}),
      },
      { actorId, note: extra.note ?? extra.declineReason ?? null },
    );
    if (!moved)
      throw conflict("This request has already moved on.", "REQUEST_CHANGED");
  }

  /** The Mayor accepts (the Foxer answers next) or declines. */
  static async mayorRespond(
    id: string,
    mayorId: string,
    accept: boolean,
    reason?: string,
    now = new Date(),
  ) {
    const r = await this.load(id, mayorId, "mayor");
    if (r.state !== "awaiting_mayor")
      throw conflict("This request isn't waiting for you.", "REQUEST_CHANGED");
    if (r.mayorDeadline && r.mayorDeadline <= now) {
      await this.expire(r.id, r.clientId, r.foxerId);
      throw conflict("The 72 hours to answer have passed.", "REQUEST_EXPIRED");
    }

    if (accept) {
      await this.move(r.id, "awaiting_mayor", "awaiting_foxer", mayorId);
      await notify(
        r.foxerId,
        "New match request",
        `${r.client.name} sent you a match request; the venue's Mayor agreed. Review it and answer.`,
        r.id,
      );
      await notify(
        r.clientId,
        "The venue agreed",
        `${r.venue?.name ?? "The venue"} agreed to your request. ${r.foxer.name} answers next.`,
        r.id,
      );
    } else {
      await this.move(r.id, "awaiting_mayor", "declined", mayorId, {
        declineReason: reason ?? null,
      });
      await notify(
        r.clientId,
        "The venue declined",
        `${r.venue?.name ?? "The venue"} can't host your request. You can send another.`,
        r.id,
      );
    }
    return present((await MatchRequestRepo.findById(r.id))!);
  }

  /**
   * The Foxer accepts or declines. A package request is priced by its
   * package, so accepting it lets the Citizen pay; any other request is
   * priced by the Foxer's quotation first (api#526).
   */
  static async foxerRespond(
    id: string,
    foxerId: string,
    accept: boolean,
    reason?: string,
  ) {
    const r = await this.load(id, foxerId, "foxer");
    if (r.state !== "awaiting_foxer")
      throw conflict("This request isn't waiting for you.", "REQUEST_CHANGED");

    if (accept) {
      const to: MatchRequestState =
        r.kind === "package" ? "accepted" : "awaiting_quote";
      await this.move(r.id, "awaiting_foxer", to, foxerId);
      await notify(
        r.clientId,
        "Match request accepted",
        to === "accepted"
          ? `${r.foxer.name} accepted your request. You can pay to book it.`
          : `${r.foxer.name} accepted your request and will send you a quotation.`,
        r.id,
      );
    } else {
      await this.move(r.id, "awaiting_foxer", "declined", foxerId, {
        declineReason: reason ?? null,
      });
      await notify(
        r.clientId,
        "Match request declined",
        `${r.foxer.name} can't take your request. You can send another.`,
        r.id,
      );
    }
    return present((await MatchRequestRepo.findById(r.id))!);
  }

  /** The Citizen withdraws a request they haven't started paying for. */
  static async cancel(id: string, clientId: string) {
    const r = await this.load(id, clientId, "client");
    if (FINAL.includes(r.state))
      throw conflict("This request has already ended.", "REQUEST_CHANGED");
    if (r.bookingId)
      throw conflict(
        "Payment has started for this request; cancel the booking instead.",
        "PAYMENT_STARTED",
      );
    await this.move(r.id, r.state, "cancelled", clientId);
    const waitingOn = r.state === "awaiting_mayor" ? r.mayorId : r.foxerId;
    await notify(
      waitingOn,
      "Match request withdrawn",
      `${r.client.name} withdrew their match request.`,
      r.id,
    );
    return present((await MatchRequestRepo.findById(r.id))!);
  }

  /**
   * Pays an accepted request. The Event and Booking are made here, once, in
   * one transaction (as the legacy flow made them at submit), then a Stripe
   * payment for the booking. Stripe's `payment_intent.succeeded` confirms the
   * booking (PaymentSvc), which is what lets the guest be checked in and
   * stamped. Paying again before that gives a new payment for the same
   * booking; nothing is made twice.
   *
   * The venue line is made `approved`: the venue already agreed to this
   * request (its Mayor accepted, or the Foxer is its Mayor or partner), and a
   * passport stamp needs the venue confirmed for the booking.
   */
  static async pay(id: string, clientId: string) {
    const r = await this.load(id, clientId, "client");
    if (r.state !== "accepted" && r.state !== "quoted")
      throw conflict(
        "This request can't be paid yet: it hasn't been accepted.",
        "NOT_ACCEPTED",
      );
    if (r.state === "quoted" || r.kind !== "package" || !r.templateId)
      throw conflict(
        "Accept the Foxer's quotation before paying.",
        "QUOTE_REQUIRED",
      );

    if (r.booking && PAID_BOOKING.includes(r.booking.status))
      throw conflict("This request is already paid.", "ALREADY_PAID");
    if (r.booking && r.booking.status !== "pending")
      throw conflict("This request's booking has ended.", "BOOKING_CLOSED");
    let made = r.booking
      ? {
          eventId: r.eventId!,
          bookingId: r.booking.id,
          total: r.booking.totalAmount,
        }
      : null;

    if (!made) {
      made = await prisma.$transaction(async (tx) => {
        const event = await EventRequestSvc.spawnRequestFromTemplate(
          {
            clientId,
            templateId: r.templateId!,
            name: r.template?.name ?? "Match request",
            description: r.note || `Match request with ${r.foxer.name}`,
            startAt: r.startAt,
            endAt: r.endAt,
            guestCount: r.guestCount,
          },
          tx,
        );
        await MatchRequestRepo.approveEvent(event.id, tx);
        const booking = await BookingRepo.createWithIds(
          {
            eventId: event.id,
            userId: clientId,
            guestCount: r.guestCount,
            totalAmount: event.totalAmount,
            hostMarkup: event.hostMarkupAmount,
            platformFee: event.platformFeeAmount,
            processingFee: event.processingFeeAmount,
            status: "pending",
            startAt: event.startAt,
            endAt: event.endAt,
          },
          tx,
        );
        await EventTransactionSvc.createTransactionsFromTemplate(
          event.id,
          booking.id,
          tx,
        );
        if (r.venueId)
          await MatchRequestRepo.approveVenueLine(booking.id, r.venueId, tx);
        // Another payment of this request got here first: roll back ours.
        if (
          !(await MatchRequestRepo.attachBooking(
            r.id,
            event.id,
            booking.id,
            clientId,
            tx,
          ))
        )
          throw conflict(
            "This request has already moved on.",
            "REQUEST_CHANGED",
          );
        return {
          eventId: event.id,
          bookingId: booking.id,
          total: booking.totalAmount,
        };
      });
      await eventTemplateCache.invalidateAll();
      await bookingCache.invalidateAll();
    }

    // Nothing to charge: the legacy flow left a free request unpaid too.
    if (!made.total.gt(0))
      return { matchRequestId: r.id, ...made, total: 0, clientSecret: null };

    // The pending payment POST /bookings makes: Stripe's success (or the
    // app's /confirm) settles it, which confirms the booking and approves
    // its lines, so every supplier is paid out. Left unpaid, it expires like
    // any booking's (PENDING_PAYMENT_TTL_MS) and the booking is cancelled,
    // freeing the dates.
    if ((await PaymentSvc.getBookingPayments(made.bookingId)).length === 0) {
      // The same `expiresAt` POST /bookings passes.
      const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
      await PaymentSvc.createPayment({
        bookingId: made.bookingId,
        amount: made.total.toNumber(),
        currency: "PHP",
        method: "pending",
        paymentType: "full",
        expiresAt,
      });
    }

    // The server works out what is due (api#561); only the Citizen may pay.
    const { clientSecret } = await PaymentSvc.createPaymentIntent(
      {
        bookingId: made.bookingId,
        description: `Match request: ${r.template?.name ?? r.id}`,
      },
      { userId: clientId },
    );
    return {
      matchRequestId: r.id,
      eventId: made.eventId,
      bookingId: made.bookingId,
      total: made.total.toNumber(),
      clientSecret,
    };
  }

  /** Ends a request the Mayor didn't answer in time. */
  private static async expire(id: string, clientId: string, foxerId: string) {
    const moved = await MatchRequestRepo.transition(
      id,
      "awaiting_mayor",
      { state: "expired" },
      { actorId: null, note: "the Mayor didn't answer within 72 hours" },
    );
    if (!moved) return false;
    await notify(
      clientId,
      "Match request expired",
      "The venue didn't answer within 72 hours, so your request has ended. You can send another.",
      id,
    );
    await notify(
      foxerId,
      "Match request expired",
      "The venue didn't answer a request for you within 72 hours, so it has ended.",
      id,
    );
    return true;
  }

  /**
   * Hourly (see `match-request-sweep.job.ts`). Idempotent: each step only
   * touches requests still waiting.
   * - Reminds a Mayor once, 24 hours before the deadline.
   * - Expires requests past the deadline.
   * - Records `paid` for accepted requests whose payment confirmed the booking.
   * - Ends accepted requests whose unpaid booking was cancelled.
   */
  static async sweep(now = new Date()) {
    let reminded = 0;
    for (const r of await MatchRequestRepo.findDueForReminder(
      new Date(now.getTime() + MAYOR_REMIND_BEFORE_MS),
    )) {
      if (r.mayorDeadline && r.mayorDeadline <= now) continue;
      if (!(await MatchRequestRepo.markReminded(r.id, now))) continue;
      await notify(
        r.mayorId,
        "A match request is waiting for you",
        "A request for your venue ends in less than 24 hours. Please accept or decline it.",
        r.id,
      );
      reminded++;
    }

    let expired = 0;
    for (const r of await MatchRequestRepo.findOverdue(now)) {
      if (await this.expire(r.id, r.clientId, r.foxerId)) expired++;
    }

    let paid = 0;
    for (const r of await MatchRequestRepo.findPaidAccepted()) {
      if (
        await MatchRequestRepo.transition(
          r.id,
          "accepted",
          { state: "paid" },
          { actorId: null, note: "payment confirmed the booking" },
        )
      )
        paid++;
    }
    // Payment started but never finished: the booking was cancelled when its
    // payment expired, so the request ends too.
    let unpaid = 0;
    for (const r of await MatchRequestRepo.findUnpaidCancelled()) {
      if (
        await MatchRequestRepo.transition(
          r.id,
          "accepted",
          { state: "cancelled" },
          { actorId: null, note: "payment not completed in time" },
        )
      ) {
        unpaid++;
        await notify(
          r.clientId,
          "Match request ended",
          "The payment wasn't completed in time, so the booking was released. You can send another request.",
          r.id,
        );
        await notify(
          r.foxerId,
          "Match request ended",
          "A request you accepted wasn't paid in time, so it has ended.",
          r.id,
        );
      }
    }
    return { reminded, expired, paid, unpaid };
  }
}
