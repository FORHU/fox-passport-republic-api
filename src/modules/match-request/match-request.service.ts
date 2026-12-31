import {
  Prisma,
  type MatchRequestKind,
  type MatchRequestState,
} from "@prisma/client";
import {
  AppError,
  badRequest,
  conflict,
  forbidden,
  notFound,
} from "../../utils/errors";
import {
  ONLY_CITIZENS_SEND,
  ONLY_EVENT_FOXERS_RECEIVE,
  mayReceiveMatchRequest,
  maySendMatchRequest,
} from "../../utils/match-request-roles";
import { prisma } from "../../utils/prisma";
import { bookingCache, eventTemplateCache } from "../../utils/cache-namespaces";
import MatchRequestRepo from "./match-request.repository";
import { PackagePriceTooLowError } from "../pricing/package-price";
import { PRICE_CHANGED } from "../pricing/price-quote";
import PackageRepriceNoticeSvc from "../event-template/package-reprice-notice.service";
import EventRequestSvc from "../event-request/event-request.service";
import EventTransactionSvc from "../event-transaction/event-transaction.service";
import BookingRepo from "../booking/booking.repository";
import PaymentSvc from "../payment/payment.service";
import NotificationSvc from "../notifications/user-notification.service";
import { hasLivePlace, venueRequired } from "../event-template/package-venue";
import MatchQuoteRepo, { type QuoteLineData } from "./match-quote.repository";
import PricingSvc from "../pricing/pricing.service";
import {
  breakdownTotals,
  lineSnapshot,
  type EventBreakdownInputLine,
} from "../pricing/event-breakdown";
import { venueItemsTotal } from "../pricing/venue-price";
import AvailabilitySvc from "../availability/availability.service";
import { currencyForCountry } from "../../utils/currency";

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

/**
 * A quotation waits 72 hours for the Citizen, the same window as the Mayor's
 * step (api#526, v1: no configurable expiry).
 */
export const QUOTE_WINDOW_MS = MAYOR_WINDOW_MS;

/** One line of a quotation, as the Foxer sends it. */
export interface QuoteLineInput {
  kind: "service" | "asset";
  listingId: string;
  /** Units; gear can be several, a service is always 1. */
  quantity?: number;
  /** The Foxer's price for one unit. */
  price: number;
}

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
    // Only a Citizen sends; only an Event Foxer receives (api#608). Both
    // read from the stored accounts, never from the request.
    const sender = await MatchRequestRepo.findSender(clientId);
    if (!sender || !maySendMatchRequest(sender))
      throw forbidden(ONLY_CITIZENS_SEND);
    const foxer = await MatchRequestRepo.findFoxer(input.foxerId);
    if (!foxer) throw notFound("Foxer");
    if (!mayReceiveMatchRequest(foxer))
      throw forbidden(ONLY_EVENT_FOXERS_RECEIVE);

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
        agreedTotal:
          input.kind === "package"
            ? await this.askedTotal(location.templateId, {
                startAt: input.startAt,
                endAt,
              })
            : null,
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

  /**
   * A request, to its Citizen, Foxer or Mayor only; with its history and its
   * quotations, newest first (api#526). The Mayor isn't shown prices: the
   * venue's part was agreed before any quotation.
   */
  static async get(id: string, userId: string) {
    const r = await MatchRequestRepo.findWithHistory(id);
    if (!r || ![r.clientId, r.foxerId, r.mayorId].includes(userId))
      throw notFound("Match request");
    const quotes = [r.clientId, r.foxerId].includes(userId)
      ? await MatchQuoteRepo.listFor(r.id)
      : [];
    return { ...present(r), quotes };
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
      const price =
        r.kind === "package" ? await this.assertPackageCoversItsCosts(r) : null;
      const to: MatchRequestState =
        r.kind === "package" ? "accepted" : "awaiting_quote";
      await this.move(r.id, "awaiting_foxer", to, foxerId);
      // A request that could not be priced when it was asked has no agreed
      // total yet. The price the Citizen is told now is the one they agree to,
      // so a rise before they pay is refused, not charged (api#973).
      if (price && r.agreedTotal == null) {
        await MatchRequestRepo.setAgreedTotal(r.id, price.toNumber());
      }
      await notify(
        r.clientId,
        "Match request accepted",
        to === "accepted"
          ? `${r.foxer.name} accepted your request.${price ? ` It comes to PHP ${price.toFixed(2)}.` : ""} You can pay to book it.`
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

  /**
   * The package may have been repriced since the Citizen asked. A higher total
   * is never charged unannounced: the first try to pay it is refused with the
   * new amount, which they then agree to by paying (api#858).
   */
  private static async assertStillTheAgreedPrice(
    r: { id: string; agreedTotal: Prisma.Decimal | null },
    total: number,
  ) {
    if (r.agreedTotal == null || r.agreedTotal.gte(total)) return;
    await MatchRequestRepo.setAgreedTotal(r.id, total);
    throw conflict(
      `The price changed from PHP ${r.agreedTotal.toFixed(2)} to PHP ${total.toFixed(2)} since you asked. Nothing was charged. Pay again to book it at the new price.`,
      PRICE_CHANGED,
    );
  }

  /**
   * What the package costs as the Citizen asks for it; null when it can't be
   * priced yet, which its Foxer is told when accepting.
   */
  private static async askedTotal(
    templateId: string | null | undefined,
    dates: { startAt: Date; endAt: Date },
  ) {
    if (!templateId) return null;
    try {
      const { breakdown } = await EventRequestSvc.pricePackageRequest(
        templateId,
        dates,
      );
      return breakdown.total;
    } catch (e) {
      if (e instanceof AppError) return null;
      throw e;
    }
  }

  /**
   * A package request is paid at its package's price, so one that price can't
   * cover isn't accepted: the Foxer reprices it first, instead of the Citizen
   * finding out when paying (api#858).
   */
  private static async assertPackageCoversItsCosts(r: {
    templateId: string | null;
    startAt: Date;
    endAt: Date;
  }) {
    if (!r.templateId) return null;
    try {
      const { breakdown } = await EventRequestSvc.pricePackageRequest(
        r.templateId,
        r,
      );
      return new Prisma.Decimal(breakdown.total);
    } catch (e) {
      if (!(e instanceof PackagePriceTooLowError)) throw e;
      throw new PackagePriceTooLowError(
        e.sellingPrice,
        e.cost,
        e.remedy,
        `Your package would sell for PHP ${e.sellingPrice.toFixed(2)} on these dates, but its Suppliers and fees come to PHP ${e.cost.toFixed(2)}. ${e.remedy}, then accept this request.`,
      );
    }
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
   * The Foxer prices a `venue` or `own_idea` request (api#526, v1): only
   * their own services and gear, each at their price, plus the request's
   * venue at the venue's own listed price for the dates and guests (it agreed
   * through the Mayor step; its price isn't the Foxer's to set). Fees are
   * FoxPassport's per-category fee and the processing fee, worked out by the
   * same pricing as packages, with no commission: the Foxer prices their own
   * lines directly. Everything is snapshotted now and never recomputed, so
   * what the Citizen accepts is what they pay. Waits 72 hours.
   */
  static async sendQuote(
    id: string,
    foxerId: string,
    input: { lines: QuoteLineInput[]; note?: string },
    now = new Date(),
  ) {
    const r = await this.load(id, foxerId, "foxer");
    if (r.state !== "awaiting_quote")
      throw conflict(
        "This request isn't waiting for a quotation.",
        "REQUEST_CHANGED",
      );

    const seen = new Set<string>();
    for (const l of input.lines) {
      const key = `${l.kind}:${l.listingId}`;
      if (seen.has(key))
        throw badRequest("Each listing can be on a quotation once.");
      seen.add(key);
      if (!(l.price >= 0)) throw badRequest("A price can't be negative.");
      if (l.kind === "service" && (l.quantity ?? 1) !== 1)
        throw badRequest("A service is quoted once; set its price instead.");
    }
    if (input.lines.length === 0 && !r.venueId)
      throw badRequest("Add at least one of your services or gear.");

    // v1: only the Foxer's own, bookable listings.
    const own = await MatchQuoteRepo.findOwnListings(
      foxerId,
      input.lines.filter((l) => l.kind === "service").map((l) => l.listingId),
      input.lines.filter((l) => l.kind === "asset").map((l) => l.listingId),
    );
    const listing = (l: QuoteLineInput) =>
      (l.kind === "service" ? own.services : own.assets).find(
        (x) => x.id === l.listingId,
      );
    for (const l of input.lines) {
      const found = listing(l);
      if (!found)
        throw badRequest(
          "A quotation can only include your own services and gear.",
        );
      if (found.status !== "available")
        throw badRequest(`${found.name} can't be booked right now.`);
    }

    // Priced in the currency of where it happens, as payment requires
    // (`createPaymentIntent`, CURRENCY_MISMATCH): refused here rather than
    // after the Citizen accepts.
    const venue = r.venueId
      ? await MatchQuoteRepo.findVenueForQuote(r.venueId)
      : null;
    const country =
      (r.placeId ? await MatchQuoteRepo.findPlaceCountry(r.placeId) : null) ??
      venue?.country ??
      null;
    const currency = currencyForCountry(country);
    for (const l of input.lines) {
      const found = listing(l)!;
      if (found.currency.toUpperCase() !== currency)
        throw conflict(
          `${found.name} is priced in ${found.currency.toUpperCase()}; this experience is paid in ${currency}.`,
          "CURRENCY_MISMATCH",
        );
    }

    const priced: (EventBreakdownInputLine & { providerId: string })[] =
      input.lines.map((l) => ({
        kind: l.kind,
        listingId: l.listingId,
        foxerId,
        providerId: foxerId,
        category: listing(l)!.category,
        unitPrice: l.price,
        quantity: l.kind === "asset" ? (l.quantity ?? 1) : 1,
      }));
    if (r.venueId) {
      if (!venue || venue.status !== "available")
        throw conflict(
          "This request's venue can't be booked right now.",
          "VENUE_UNAVAILABLE",
        );
      const { itemsTotal } = venueItemsTotal(
        venue,
        r.startAt,
        r.endAt,
        r.guestCount,
      );
      priced.push({
        kind: "venue",
        listingId: venue.id,
        foxerId: venue.mayorId,
        providerId: venue.mayorId,
        category: venue.category,
        unitPrice: itemsTotal,
        quantity: 1,
      });
    }

    const breakdown = await PricingSvc.calculateEventBreakdownForLines(
      priced,
      0,
    );
    const totals = breakdownTotals(breakdown);
    const lines: QuoteLineData[] = breakdown.lines.map((line, i) => {
      const p = priced[i];
      const snap = lineSnapshot(line);
      return {
        kind: p.kind as "service" | "asset" | "venue",
        serviceId: p.kind === "service" ? p.listingId : null,
        assetId: p.kind === "asset" ? p.listingId : null,
        venueId: p.kind === "venue" ? p.listingId : null,
        providerId: p.providerId,
        quantity: line.quantity,
        agreedPrice: snap.agreedPrice,
        category: snap.category,
        commissionPct: snap.commissionPct,
        commissionAmount: snap.commissionAmount,
        platformFeePct: snap.platformFeePct,
        platformFeeAmount: snap.platformFeeAmount,
        processingFeeAmount: snap.processingFeeAmount,
      };
    });

    const quote = await MatchQuoteRepo.createSent(
      {
        matchRequestId: r.id,
        foxerId,
        expiresAt: new Date(now.getTime() + QUOTE_WINDOW_MS),
        note: input.note?.trim() || null,
        itemsTotal: totals.itemsTotal,
        platformFeeAmount: totals.platformFeeAmount,
        processingFeeAmount: totals.processingFeeAmount,
        totalAmount: totals.totalAmount,
        feePolicyId: breakdown.feePolicyId ?? null,
      },
      lines,
      foxerId,
    );
    if (!quote)
      throw conflict("This request has already moved on.", "REQUEST_CHANGED");
    await notify(
      r.clientId,
      "You have a quotation",
      `${r.foxer.name} sent you a quotation. Review it within 72 hours to accept or decline.`,
      r.id,
    );
    return quote;
  }

  /** The Citizen accepts the quotation: the request can be paid. */
  static async acceptQuote(id: string, clientId: string, now = new Date()) {
    const { r, quote } = await this.openQuote(id, clientId, now);
    if (
      !(await MatchQuoteRepo.answer(
        quote.id,
        "accepted",
        { id: r.id, to: "accepted" },
        { actorId: clientId, note: "quotation accepted" },
        { at: now },
      ))
    )
      throw conflict("This quotation has already moved on.", "REQUEST_CHANGED");
    await notify(
      r.foxerId,
      "Quotation accepted",
      `${r.client.name} accepted your quotation and can now pay.`,
      r.id,
    );
    return this.get(r.id, clientId);
  }

  /**
   * The Citizen declines the quotation, with an optional reason: the request
   * goes back to the Foxer, who can send a new one. The old one is kept.
   */
  static async declineQuote(
    id: string,
    clientId: string,
    reason?: string,
    now = new Date(),
  ) {
    const { r, quote } = await this.openQuote(id, clientId, now);
    const why = reason?.trim() || null;
    if (
      !(await MatchQuoteRepo.answer(
        quote.id,
        "declined",
        { id: r.id, to: "awaiting_quote" },
        {
          actorId: clientId,
          note: why ? `quotation declined: ${why}` : "quotation declined",
        },
        { at: now, declineReason: why },
      ))
    )
      throw conflict("This quotation has already moved on.", "REQUEST_CHANGED");
    await notify(
      r.foxerId,
      "Quotation declined",
      `${r.client.name} declined your quotation${why ? `: "${why}"` : ""}. You can send a new one.`,
      r.id,
    );
    return this.get(r.id, clientId);
  }

  /**
   * The Citizen's request and the quotation waiting for them. One that has
   * run out of time is expired here, as the sweep would, and refused.
   */
  private static async openQuote(id: string, clientId: string, now: Date) {
    const r = await this.load(id, clientId, "client");
    const quote =
      r.state === "quoted" ? await MatchQuoteRepo.findSent(r.id) : null;
    if (!quote)
      throw conflict(
        "There's no quotation waiting for you on this request.",
        "REQUEST_CHANGED",
      );
    if (quote.expiresAt <= now) {
      await this.expireQuote(quote.id, r.id, r.clientId, r.foxerId, now);
      throw conflict(
        "This quotation wasn't answered within 72 hours. The Foxer can send a new one.",
        "QUOTE_EXPIRED",
      );
    }
    return { r, quote };
  }

  /** A quotation unanswered for 72 hours: back to the Foxer to re-quote. */
  private static async expireQuote(
    quoteId: string,
    requestId: string,
    clientId: string,
    foxerId: string,
    now: Date,
  ) {
    const expired = await MatchQuoteRepo.answer(
      quoteId,
      "expired",
      { id: requestId, to: "awaiting_quote" },
      { actorId: null, note: "the quotation wasn't answered within 72 hours" },
      { at: now },
    );
    if (!expired) return false;
    await notify(
      clientId,
      "Quotation expired",
      "A quotation wasn't answered within 72 hours. The Foxer can send you a new one.",
      requestId,
    );
    await notify(
      foxerId,
      "Quotation expired",
      "Your quotation wasn't answered within 72 hours. You can send a new one.",
      requestId,
    );
    return true;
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
    if (r.state === "quoted")
      throw conflict(
        "Accept the Foxer's quotation before paying.",
        "QUOTE_REQUIRED",
      );
    // A package is priced by its package; anything else by the accepted
    // quotation (api#526).
    const fromPackage = r.kind === "package" && !!r.templateId;
    const quote = fromPackage ? null : await MatchQuoteRepo.findAccepted(r.id);
    if (!fromPackage && !quote)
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
      if (fromPackage) {
        // The package may have changed since it was accepted: tell its Foxer.
        try {
          const { breakdown } = await EventRequestSvc.pricePackageRequest(
            r.templateId!,
            r,
          );
          await this.assertStillTheAgreedPrice(r, breakdown.total);
        } catch (e) {
          if (e instanceof PackagePriceTooLowError)
            await PackageRepriceNoticeSvc.tellOwner(
              {
                id: r.templateId!,
                name: r.template?.name ?? "your package",
                ownerId: r.foxerId,
              },
              e,
              r.startAt,
              r.endAt,
            );
          throw e;
        }
      }
      made = await prisma.$transaction(async (tx) => {
        const event = quote
          ? // The accepted quotation's prices and fees, exactly as sent. No
            // package, so no template; the Citizen at their own Place is the
            // Event Owner, the Foxer runs it.
            await MatchQuoteRepo.createEvent(
              {
                clientId,
                organizerId: r.foxerId,
                name: r.venue?.name
                  ? `Experience at ${r.venue.name}`
                  : r.place?.name
                    ? `Experience at ${r.place.name}`
                    : `Experience with ${r.foxer.name}`,
                description: r.note || `Match request with ${r.foxer.name}`,
                eventCategory: "other",
                startAt: r.startAt,
                endAt: r.endAt,
                guestCount: r.guestCount,
                placeId: r.placeId,
                itemsTotal: quote.itemsTotal,
                hostMarkupAmount: 0,
                platformFeeAmount: quote.platformFeeAmount,
                processingFeeAmount: quote.processingFeeAmount,
                totalAmount: quote.totalAmount,
                commissionPct: 0,
                feePolicyId: quote.feePolicyId,
                requestStatus: "approved",
                eventStatus: "pending",
              },
              tx,
            )
          : await EventRequestSvc.spawnRequestFromTemplate(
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
        if (!quote) await MatchRequestRepo.approveEvent(event.id, tx);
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
        if (quote) {
          // Take the dates off every quoted listing's calendar first, as the
          // package path does, so nothing quoted can be booked twice.
          const dateRange = { start: event.startAt, end: event.endAt };
          await AvailabilitySvc.reserve(
            tx,
            quote.lines.map((l) =>
              l.kind === "asset"
                ? {
                    kind: "asset" as const,
                    itemId: l.assetId!,
                    dateRange,
                    quantity: l.quantity,
                  }
                : l.kind === "service"
                  ? {
                      kind: "service" as const,
                      itemId: l.serviceId!,
                      dateRange,
                      eventId: event.id,
                    }
                  : { kind: "venue" as const, itemId: l.venueId!, dateRange },
            ),
          );
          // One event line per quotation line, with its snapshot, so payouts
          // and refunds read the prices the Citizen accepted.
          await MatchQuoteRepo.createLines(
            event.id,
            booking.id,
            quote.lines,
            tx,
          );
        } else {
          await EventTransactionSvc.createTransactionsFromTemplate(
            event.id,
            booking.id,
            tx,
          );
        }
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

    // Quotations unanswered for 72 hours go back to the Foxer (api#526).
    let quotesExpired = 0;
    for (const q of await MatchQuoteRepo.findExpired(now)) {
      if (
        await this.expireQuote(
          q.id,
          q.matchRequestId,
          q.matchRequest.clientId,
          q.matchRequest.foxerId,
          now,
        )
      )
        quotesExpired++;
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
    return { reminded, expired, quotesExpired, paid, unpaid };
  }
}
