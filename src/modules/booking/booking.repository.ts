import { prisma, AppTransactionClient } from "../../utils/prisma";
import {
  Prisma,
  BookingProblemStatus,
  BookingStatus,
  PaymentStatus,
  InviteStatus,
} from "@prisma/client";
import { BookingWithRelations } from "../../types/prisma.d";
import { bookingCache } from "../../utils/cache-namespaces";
import { notFound } from "../../utils/errors";
import { ON_LIST } from "./attendee.where";
import PayableRepo from "../payment/payable.repository";
import { closedWeekdays } from "../availability/blocked-days";
import { RESERVING_TRANSACTION_STATUSES } from "../availability/availability.types";
import {
  ARRIVABLE_STATUSES,
  COMPLETABLE_STATUSES,
  OPEN_STATUSES,
  statusChange,
  customerConfirmation,
} from "../../utils/booking-status";

/**
 * What a ticket needs to say where its event is: the booked venue's spot,
 * name, address and photo, and the event template's spot and photo as the
 * fallback. `booking.place.ts` picks between them.
 */
const PLACE_INCLUDE = {
  event: {
    include: {
      template: {
        select: {
          lat: true,
          lng: true,
          images: { take: 1, select: { url: true } },
        },
      },
    },
  },
  venueTransactions: {
    where: {
      included: true,
      status: { in: [...RESERVING_TRANSACTION_STATUSES] },
    },
    orderBy: { createdAt: "asc" },
    select: {
      venue: {
        select: {
          lat: true,
          lng: true,
          name: true,
          address: true,
          city: true,
          images: { take: 1, select: { url: true } },
        },
      },
    },
    take: 1,
  },
} satisfies Prisma.BookingInclude;

export default class BookingRepo {
  /**
   * Retires the cached booking reads. Wrapped around **every** write below.
   *
   * `docs/REDIS-PLAN.md` §0 put caching in the services and kept it out of the
   * repositories, and read-through caching is still there. Invalidation is the
   * half that moved, because the two are not the same problem: a cache that
   * fills in the wrong place is a design smell, and a cache that is not retired
   * is a user seeing their own payment as unpaid.
   *
   * Scattering the bump across the services meant every future write had to
   * remember - and two of them already did not: the reminder cron and the
   * expiry sweep both wrote booking rows behind the services' backs. Here there
   * is nothing to remember. A write that reaches the database reaches this
   * line, because it is the same line.
   *
   * It bumps on writes that no cached read includes, which costs a colder
   * cache and buys never having to decide which those are.
   */
  private static async retiring<T>(write: Promise<T>): Promise<T> {
    const result = await write;
    await bookingCache.invalidateAll();
    return result;
  }

  static async create(
    data: Prisma.BookingCreateInput,
    tx?: AppTransactionClient,
  ) {
    const write = (tx ?? prisma).booking.create({
      data,
      include: {
        event: true,
        user: { select: { name: true, email: true } },
        attendees: true,
      },
    });
    return tx ? write : this.retiring(write);
  }

  /**
   * A booking created from ids already in hand, rather than through relations.
   *
   * Two callers outside this module were doing this against `prisma` directly:
   * the match flow, and - stranger - the review flow, which fabricates a
   * booking so that a review has something to hang off. See the flag in
   * `docs/REDIS-PLAN.md` §3 about that second one.
   */
  /**
   * `tx`: when supplied (the match-flow atomicity refactor), participates in
   * the caller's own transaction and skips `retiring`'s cache invalidation —
   * see the identical note on EventTemplateRepo.attachVenue. The caller
   * invalidates bookingCache itself, once, after its transaction commits.
   */
  static async createWithIds(
    data: Prisma.BookingUncheckedCreateInput,
    tx?: AppTransactionClient,
  ) {
    if (tx) return tx.booking.create({ data });
    return this.retiring(prisma.booking.create({ data }));
  }

  /** `hasReview` is what hides the "leave a review" button. */
  static async setHasReview(id: string, hasReview: boolean) {
    return this.retiring(
      prisma.booking.update({ where: { id }, data: { hasReview } }),
    );
  }

  static async findAll(filters: Prisma.BookingWhereInput, skip = 0, take = 10) {
    const [bookings, total] = await Promise.all([
      prisma.booking.findMany({
        where: filters,
        include: {
          event: true,
          user: { select: { name: true, email: true } },
        },
        orderBy: { createdAt: "desc" },
        skip,
        take,
      }),
      prisma.booking.count({ where: filters }),
    ]);
    return { bookings, total };
  }

  static async findById(id: string): Promise<BookingWithRelations | null> {
    return prisma.booking.findUnique({
      where: { id },
      include: {
        event: {
          include: {
            host: { select: { id: true, name: true, imgId: true } },
          },
        },
        user: { select: { id: true, name: true, email: true } },
        // Guests taken off after their invitation (api#569) are not on it.
        attendees: {
          where: ON_LIST,
          include: {
            invitedBy: { select: { id: true, name: true } },
          },
        },
        assetTransactions: {
          include: {
            asset: { select: { name: true } },
          },
        },
        serviceTransactions: {
          include: {
            service: { select: { name: true } },
          },
        },
        venueTransactions: {
          include: {
            venue: true,
          },
        },
      },
    });
  }

  /**
   * The booking a cancellation has to reason about: every payment, and every
   * cancellation policy that could apply to it - the template's, and each
   * booked venue's and service's own.
   *
   * Moved out of the controller unchanged. It is deliberately the heaviest
   * read in the module and is not cached: it is loaded to decide a refund
   * percentage, and a stale answer there is money.
   */
  static async findForCancellation(
    id: string,
    tx: AppTransactionClient = prisma,
  ) {
    return tx.booking.findUnique({
      where: { id },
      include: {
        user: { select: { id: true, name: true, email: true } },
        event: {
          include: {
            template: {
              include: {
                cancellationPolicy: {
                  include: {
                    rules: { orderBy: { hoursBeforeEvent: "desc" } },
                  },
                },
              },
            },
            venueTransactions: {
              include: {
                venue: {
                  include: {
                    cancellationPolicy: {
                      include: {
                        rules: { orderBy: { hoursBeforeEvent: "desc" } },
                      },
                    },
                  },
                },
              },
            },
            serviceTransactions: {
              include: {
                service: {
                  include: {
                    cancellationPolicy: {
                      include: {
                        rules: { orderBy: { hoursBeforeEvent: "desc" } },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });
  }

  /** The host scans this at the door; the organiser id is what authorises them. */
  static async findByTicketCode(ticketCode: string) {
    return prisma.booking.findUnique({
      where: { ticketCode },
      include: {
        event: {
          select: {
            id: true,
            organizerId: true,
            name: true,
            eventStatus: true,
          },
        },
      },
    });
  }

  /**
   * Carries the booking and its event because the check-in path authorises
   * against the organiser. A guest taken off the list (api#569) has no
   * ticket code left, so this never finds them.
   */
  static async findAttendeeByTicketCodeForCheckIn(ticketCode: string) {
    return prisma.bookingAttendee.findUnique({
      where: { ticketCode },
      include: {
        booking: {
          include: {
            event: {
              select: {
                id: true,
                organizerId: true,
                name: true,
                eventStatus: true,
              },
            },
          },
        },
      },
    });
  }

  /**
   * Start dates of the live bookings against every event built from a template.
   *
   * Two queries rather than a join through `event`, as it was written in the
   * controller: the id list is small and the shape is what the availability
   * calendar wants.
   */
  static async findBookedStartsByTemplate(templateId: string) {
    const events = await prisma.event.findMany({
      where: { templateId },
      select: { id: true },
    });

    return prisma.booking.findMany({
      where: {
        eventId: { in: events.map((e) => e.id) },
        status: { notIn: ["cancelled"] },
        startAt: { gte: new Date() },
      },
      select: { startAt: true },
    });
  }

  /**
   * The package's Event Foxer's blocked ranges (`FoxerUnavailability`) from
   * `from` to `to` — their days off close the package's calendar too.
   */
  static async findTemplateOwnerBlocked(
    templateId: string,
    from: Date,
    to: Date,
  ) {
    const template = await prisma.eventTemplate.findUnique({
      where: { id: templateId },
      select: { ownerId: true },
    });
    if (!template) return [];
    return prisma.foxerUnavailability.findMany({
      where: {
        userId: template.ownerId,
        startDate: { lte: to },
        endDate: { gte: from },
      },
      select: { startDate: true, endDate: true },
    });
  }

  /**
   * When this package's venues are taken, from now on: by any booking that
   * holds them (another package, a direct venue booking, one still awaiting
   * the Mayor), and by dates the venue blocked by hand. The same rows and
   * statuses the venue check at booking time reads (lockAndCheckVenue).
   * Optional venues are left out: a guest can drop one, so its dates do not
   * close the whole package; booking still checks them.
   */
  static async findVenueTakenByTemplate(templateId: string) {
    const templateVenues = await prisma.eventTemplateVenue.findMany({
      where: { templateId, isOptional: false, venueId: { not: null } },
      select: {
        venue: {
          select: { id: true, blockedDates: true, operatingHours: true },
        },
      },
    });
    const venues = templateVenues.flatMap((tv) => (tv.venue ? [tv.venue] : []));
    if (venues.length === 0) {
      return { ranges: [], blockedDates: [], closedWeekdays: [] as number[] };
    }

    const now = new Date();
    const taken = await prisma.eventVenueTransaction.findMany({
      where: {
        venueId: { in: venues.map((v) => v.id) },
        status: { in: [...RESERVING_TRANSACTION_STATUSES] },
        event: { endAt: { gt: now } },
      },
      select: { event: { select: { startAt: true, endAt: true } } },
    });

    return {
      ranges: taken.map((t) => t.event),
      blockedDates: venues.flatMap((v) => v.blockedDates),
      // Weekdays any of them is closed, from its weekly hours (api#549).
      closedWeekdays: [
        ...new Set(
          venues.flatMap((v) => [...closedWeekdays(v.operatingHours)]),
        ),
      ],
    };
  }

  /**
   * What the Stripe webhook needs to know before it touches a booking.
   *
   * Narrow on purpose: the status and the existing intent id decide whether
   * either write happens at all, and the two ids are for the announcement -
   * this is the one handler with nobody in the room, and the browser that
   * started the payment is sitting on a page waiting for exactly this.
   */
  static async findPaymentContext(id: string) {
    return prisma.booking.findUnique({
      where: { id },
      select: {
        id: true,
        status: true,
        stripePaymentId: true,
        userId: true,
        eventId: true,
        event: { select: { organizerId: true } },
      },
    });
  }

  static async findConfirmationDetails(id: string) {
    return prisma.booking.findUnique({
      where: { id },
      select: {
        startAt: true,
        user: { select: { email: true } },
        event: { select: { name: true } },
        venueTransactions: {
          select: { included: true, venue: { select: { name: true } } },
        },
      },
    });
  }

  static async setStripePaymentId(
    id: string,
    stripePaymentId: string,
    tx?: AppTransactionClient,
  ) {
    const write = (tx ?? prisma).booking.update({
      where: { id },
      data: { stripePaymentId },
    });
    return tx ? write : this.retiring(write);
  }

  /** A payment confirms only a booking still waiting for one (api#553). */
  static async markConfirmed(id: string) {
    const { count } = await this.retiring(
      prisma.booking.updateMany({
        where: { id, status: BookingStatus.pending },
        data: { status: BookingStatus.confirmed },
      }),
    );
    return count === 1;
  }

  /**
   * The writes the cancellation and confirmation flows do, which lived in
   * `booking.controller.ts` next to the Stripe calls that decided them.
   *
   * `cancel` and `markPaymentCancelled` are deliberately not `updateStatus`
   * above: that one returns the event and the user for an announcement these
   * paths make themselves, from a booking they have already loaded.
   */
  /**
   * Settles a booking of an Event flagged for review (BookingSvc.
   * settleForReview), once: the status in the `where` is the claim, so a
   * second attempt matches nothing and gets `false`. Attended needs a paid
   * booking, as check-in does; a no-show may close an unpaid one too.
   */
  static async settleForReview(id: string, attended: boolean) {
    const { count } = await this.retiring(
      prisma.booking.updateMany({
        where: attended
          ? {
              id,
              status: { in: [BookingStatus.confirmed, BookingStatus.active] },
            }
          : {
              id,
              status: {
                in: [
                  BookingStatus.pending,
                  BookingStatus.confirmed,
                  BookingStatus.active,
                ],
              },
            },
        data: attended
          ? { checkedIn: true, ...statusChange(BookingStatus.completed) }
          : { status: BookingStatus.cancelled },
      }),
    );
    return count === 1;
  }

  /**
   * Paid bookings of events flagged for review that ended between the two and
   * nobody settled or reported (BookingSvc.completeUnattended).
   */
  private static unattended(from: Date, before: Date) {
    return {
      status: { in: [BookingStatus.confirmed, BookingStatus.active] },
      endAt: { gte: from, lte: before },
      event: {
        reviewFlaggedAt: { not: null },
        bookings: { none: { checkedIn: true } },
      },
      problems: { none: { status: BookingProblemStatus.open } },
    } satisfies Prisma.BookingWhereInput;
  }

  static async findUnattended(
    from: Date,
    before: Date,
    take: number,
    ids?: string[],
  ) {
    return prisma.booking.findMany({
      where: { id: ids && { in: ids }, ...this.unattended(from, before) },
      select: { id: true },
      orderBy: { endAt: "asc" },
      take,
    });
  }

  /** Once, checked again in the write. Nobody is marked as checked in. */
  static async completeUnattended(id: string, from: Date, before: Date) {
    const { count } = await this.retiring(
      prisma.booking.updateMany({
        where: { id, ...this.unattended(from, before) },
        data: statusChange(BookingStatus.completed),
      }),
    );
    return count === 1;
  }

  /** Never a completed booking: that one has been paid out. */
  static async cancel(id: string) {
    await this.retiring(
      prisma.booking.updateMany({
        where: { id, status: { not: BookingStatus.completed } },
        data: { status: BookingStatus.cancelled },
      }),
    );
    return prisma.booking.findUniqueOrThrow({ where: { id } });
  }

  /**
   * Cancels a paid (or unpaid) booking and frees the dates its lines hold
   * (api#545): calendars follow the lines' status, not the booking's. A
   * booking that has started (`active`) keeps its lines, and a completed one
   * is left as it is. No money moves here: payouts are made only when a
   * booking completes, which a cancelled one never does.
   */
  static async cancelAndFreeDates(id: string) {
    await this.retiring(
      prisma.$transaction(async (tx) => {
        // The booking before its lines, the order every cancellation and change
        // takes them in, so two of them can't deadlock (api#930).
        await tx.$executeRaw`SELECT id FROM bookings WHERE id = ${id} FOR UPDATE`;
        const booking = await tx.booking.findUnique({
          where: { id },
          select: { status: true },
        });
        if (!booking || booking.status === BookingStatus.completed) return;
        if (
          booking.status === BookingStatus.pending ||
          booking.status === BookingStatus.confirmed
        ) {
          const where = {
            bookingId: id,
            status: { in: [...RESERVING_TRANSACTION_STATUSES] },
          };
          const data = { status: "cancelled" as const };
          await tx.eventAssetTransaction.updateMany({ where, data });
          await tx.eventServiceTransaction.updateMany({ where, data });
          await tx.eventVenueTransaction.updateMany({ where, data });
        }
        await tx.booking.updateMany({
          where: { id, status: { not: BookingStatus.completed } },
          data: { status: BookingStatus.cancelled },
        });
      }),
    );
    return prisma.booking.findUniqueOrThrow({ where: { id } });
  }

  /**
   * Cancels a booking that is still unpaid and frees what it holds: calendars
   * follow its lines' status, not the booking's. False when it was paid or
   * cancelled in the meantime, and then nothing changes.
   */
  /**
   * Claims a paid booking's cancellation before any money moves (api#670,
   * audit INT-05): cancels it and frees its dates, once. Only a booking still
   * `pending`, `confirmed` or `active` is claimed, so a second cancel at
   * the same moment, or a check-in that already completed it, loses (null)
   * and refunds nothing. A check-in after the claim can't complete it either
   * (`checkIn` needs a live status), so no payout follows a refund.
   *
   * `heldInTx` runs once the booking is held, while its lines are still as
   * they were; what it throws stops the cancellation.
   */
  static async claimPaidCancellation(
    id: string,
    claimedInTx?: (tx: AppTransactionClient) => Promise<void>,
    heldInTx?: (tx: AppTransactionClient) => Promise<void>,
  ) {
    const live = [
      BookingStatus.pending,
      BookingStatus.confirmed,
      BookingStatus.active,
    ];
    const lost = new Error("Cancellation already claimed");
    const claimed = await this.retiring(
      prisma
        .$transaction(async (tx) => {
          // The booking before its lines, as `cancelAndFreeDates`.
          await tx.$executeRaw`SELECT id FROM bookings WHERE id = ${id} FOR UPDATE`;
          const booking = await tx.booking.findUnique({
            where: { id },
            select: { status: true },
          });
          if (!booking || !live.some((s) => s === booking.status)) throw lost;
          await heldInTx?.(tx);
          // As `cancelAndFreeDates`: a booking that has started keeps its
          // lines.
          if (booking.status !== BookingStatus.active) {
            const where = {
              bookingId: id,
              status: { in: [...RESERVING_TRANSACTION_STATUSES] },
            };
            const data = { status: "cancelled" as const };
            await tx.eventAssetTransaction.updateMany({ where, data });
            await tx.eventServiceTransaction.updateMany({ where, data });
            await tx.eventVenueTransaction.updateMany({ where, data });
          }
          const { count } = await tx.booking.updateMany({
            where: { id, status: { in: live } },
            data: { status: BookingStatus.cancelled },
          });
          // Undoes the lines too.
          if (count === 0) throw lost;
          await claimedInTx?.(tx);
          return true;
        })
        .catch((err) => {
          if (err === lost) return false;
          throw err;
        }),
    );
    return claimed ? prisma.booking.findUniqueOrThrow({ where: { id } }) : null;
  }

  static async cancelUnpaid(id: string): Promise<boolean> {
    const notUnpaid = new Error("Booking is not unpaid");
    return this.retiring(
      prisma
        .$transaction(async (tx) => {
          // The booking before its lines, as `cancelAndFreeDates`.
          await tx.$executeRaw`SELECT id FROM bookings WHERE id = ${id} FOR UPDATE`;
          const where = {
            bookingId: id,
            status: { in: [...RESERVING_TRANSACTION_STATUSES] },
          };
          const data = { status: "cancelled" as const };
          await tx.eventAssetTransaction.updateMany({ where, data });
          await tx.eventServiceTransaction.updateMany({ where, data });
          await tx.eventVenueTransaction.updateMany({ where, data });
          const { count } = await tx.booking.updateMany({
            where: { id, status: BookingStatus.pending },
            data: { status: BookingStatus.cancelled },
          });
          // Undoes the lines too.
          if (count === 0) throw notUnpaid;
          // A payment is saved before its booking is confirmed (api#953).
          const paid = await PayableRepo.settledPayments([id], tx);
          if (paid.length > 0) throw notUnpaid;
          return true;
        })
        .catch((err) => {
          if (err === notUnpaid) return false;
          throw err;
        }),
    );
  }

  /** Only one still open: it may have been paid since it was read (api#953). */
  static async markPaymentCancelled(paymentId: string) {
    return this.retiring(
      prisma.payment.updateMany({
        where: { id: paymentId, status: PaymentStatus.pending },
        data: { status: PaymentStatus.cancelled },
      }),
    );
  }

  static async setPaymentTransaction(
    paymentId: string,
    data: { transactionId: string; method: string },
  ) {
    return this.retiring(
      prisma.payment.update({
        where: { id: paymentId },
        data: {
          providerReference: data.transactionId,
          method: data.method,
        },
      }),
    );
  }

  /**
   * Checks a guest in once: null when they were already in, so two scans of
   * the same code at the same moment can't both let someone through.
   */
  static async markAttendeeCheckedIn(
    attendeeId: string,
    options: { acceptDeclined?: boolean } = {},
  ) {
    return this.retiring(
      prisma.$transaction(async (tx) => {
        const { count } = await tx.bookingAttendee.updateMany({
          where: { id: attendeeId, checkedIn: false },
          data: { checkedIn: true },
        });
        if (count === 0) return null;
        // Turning up is an answer: a still-pending invitation is accepted
        // (api#605). A declined one is accepted only when the guest changed
        // their answer at the door (`acceptDeclined`); an accepted one stays.
        await tx.bookingAttendee.updateMany({
          where: {
            id: attendeeId,
            inviteStatus: {
              in: options.acceptDeclined
                ? [InviteStatus.pending, InviteStatus.declined]
                : [InviteStatus.pending],
            },
          },
          data: {
            inviteStatus: InviteStatus.accepted,
            respondedAt: new Date(),
          },
        });
        return tx.bookingAttendee.findUnique({ where: { id: attendeeId } });
      }),
    );
  }

  /** A person's name, for telling a guest who checked them in (api#605). */
  static async findUserName(userId: string) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { name: true },
    });
    return user?.name ?? null;
  }

  /** Checks the citizen who booked in once: false when already in (api#605). */
  static async markBookerCheckedIn(bookingId: string) {
    const { count } = await this.retiring(
      prisma.booking.updateMany({
        where: { id: bookingId, bookerCheckedInAt: null },
        data: { bookerCheckedInAt: new Date() },
      }),
    );
    return count === 1;
  }

  /**
   * The places a person has at events (api#605): a booking they made, or a
   * booking whose guest list they are on (invited, or joined a free event).
   * Either of `eventId` (one event, any state, so the door can say why it
   * refuses) or the door-open window around now.
   */
  static async findPersonPlaces(
    personId: string,
    where: { eventId: string } | { from: Date; to: Date },
  ) {
    const scope: Prisma.BookingWhereInput =
      "eventId" in where
        ? { eventId: where.eventId }
        : {
            status: {
              in: [
                BookingStatus.confirmed,
                BookingStatus.active,
                BookingStatus.completed,
              ],
            },
            startAt: { lte: where.to },
            endAt: { gte: where.from },
          };
    return prisma.booking.findMany({
      where: {
        ...scope,
        OR: [
          { userId: personId },
          { attendees: { some: { userId: personId, ...ON_LIST } } },
        ],
      },
      orderBy: { startAt: "asc" },
      include: {
        event: {
          select: {
            id: true,
            organizerId: true,
            name: true,
            eventStatus: true,
          },
        },
        attendees: { where: { userId: personId, ...ON_LIST } },
      },
    });
  }

  static async update(id: string, data: Prisma.BookingUncheckedUpdateInput) {
    return this.retiring(
      prisma.booking.update({
        where: { id },
        data,
        include: { attendees: { where: ON_LIST } },
      }),
    );
  }

  /**
   * Adds guests, all or none. `check` sees the booking as it is under its row
   * lock, so two requests at once can't both take the last place.
   */
  static async addAttendees(
    bookingId: string,
    rows: Prisma.BookingAttendeeUncheckedCreateWithoutBookingInput[],
    check: (booking: {
      userId: string;
      status: BookingStatus;
      stripePaymentId: string | null;
      totalAmount: Prisma.Decimal;
      guestCount: number;
      isGuestListLocked: boolean;
      attendees: { email: string | null }[];
      publicListing: { openSpots: number } | null;
    }) => void,
  ) {
    return this.retiring(
      prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT id FROM bookings WHERE id = ${bookingId} FOR UPDATE`;
        const booking = await tx.booking.findUnique({
          where: { id: bookingId },
          select: {
            userId: true,
            status: true,
            stripePaymentId: true,
            totalAmount: true,
            guestCount: true,
            isGuestListLocked: true,
            attendees: { where: ON_LIST, select: { email: true } },
            publicListing: { select: { openSpots: true } },
          },
        });
        if (!booking) throw notFound("Booking");
        check(booking);

        return tx.bookingAttendee.createManyAndReturn({
          data: rows.map((row) => ({ ...row, bookingId })),
          include: { invitedBy: { select: { id: true, name: true } } },
        });
      }),
    );
  }

  /**
   * Who to tell when a booking ends: everyone on its guest list who hasn't
   * declined, people who joined a public event included, never the citizen
   * who booked.
   */
  static async findGuestsToTell(bookingId: string) {
    const booking = await prisma.booking.findUnique({
      where: { id: bookingId },
      select: {
        userId: true,
        attendees: {
          where: { inviteStatus: { notIn: ["declined", "cancelled"] } },
          select: { userId: true, email: true, firstName: true },
        },
      },
    });
    if (!booking) return [];
    return booking.attendees.filter((a) => a.userId !== booking.userId);
  }

  /**
   * Takes a guest off the list. Someone who joined a public event gives their
   * spot back to the listing, as leaving does (api#590), so the open spots
   * and the guest list still add up to the booked guests.
   *
   * A guest who was already invited stays as `cancelled` (api#569), with no
   * ticket and no invitation link left: the record of the invitation is kept,
   * but nothing it handed out works. Anyone else is deleted.
   */
  static async removeAttendee(attendeeId: string) {
    return this.retiring(
      prisma.$transaction(async (tx) => {
        const current = await tx.bookingAttendee.findUniqueOrThrow({
          where: { id: attendeeId },
          select: { invitedAt: true },
        });
        const row = current.invitedAt
          ? await tx.bookingAttendee.update({
              where: { id: attendeeId },
              data: {
                inviteStatus: "cancelled",
                ticketCode: null,
                invitationTokenHash: null,
              },
            })
          : await tx.bookingAttendee.delete({ where: { id: attendeeId } });
        if (row.joinedAt) {
          await tx.bookingPublicListing.updateMany({
            where: { bookingId: row.bookingId },
            data: { openSpots: { increment: 1 } },
          });
        }
        return row;
      }),
    );
  }

  static async findAttendeeById(id: string) {
    return prisma.bookingAttendee.findUnique({
      where: { id },
      include: {
        booking: { include: { event: { select: { name: true } } } },
      },
    });
  }

  static async updateAttendee(
    id: string,
    data: Prisma.BookingAttendeeUncheckedUpdateInput,
  ) {
    return this.retiring(
      prisma.bookingAttendee.update({ where: { id }, data }),
    );
  }

  /**
   * Closes or reopens the guest list. `check` sees the booking under the row
   * lock `addAttendees` takes, so no guest slips in while it closes.
   */
  static async setGuestListLocked(
    bookingId: string,
    locked: boolean,
    check: (booking: {
      userId: string;
      status: BookingStatus;
      startAt: Date;
    }) => void,
  ) {
    return this.retiring(
      prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT id FROM bookings WHERE id = ${bookingId} FOR UPDATE`;
        const booking = await tx.booking.findUnique({
          where: { id: bookingId },
          select: { userId: true, status: true, startAt: true },
        });
        if (!booking) throw notFound("Booking");
        check(booking);
        await tx.booking.update({
          where: { id: bookingId },
          data: { isGuestListLocked: locked },
        });
        await tx.bookingAttendee.updateMany({
          where: { bookingId, isDraft: locked },
          data: { isDraft: !locked },
        });
      }),
    );
  }

  static async findByUserId(userId: string, skip = 0, take = 10) {
    const where = { userId };
    const [bookings, total] = await Promise.all([
      prisma.booking.findMany({
        where,
        include: PLACE_INCLUDE,
        orderBy: { createdAt: "desc" },
        skip,
        take,
      }),
      prisma.booking.count({ where }),
    ]);
    return { bookings, total };
  }

  static async findUpcomingByUserId(userId: string) {
    return prisma.booking.findMany({
      where: {
        userId,
        status: { notIn: ["cancelled", "completed"] },
        startAt: { gte: new Date() },
      },
      include: PLACE_INCLUDE,
      orderBy: { startAt: "asc" },
    });
  }

  /** Non-terminal bookings starting within the window that still need a reminder and/or payment nudge. */
  static async findUpcomingNeedingReminder(windowStart: Date, windowEnd: Date) {
    return prisma.booking.findMany({
      where: {
        startAt: { gte: windowStart, lte: windowEnd },
        status: { notIn: [BookingStatus.cancelled, BookingStatus.completed] },
        OR: [
          { reminderSentAt: null },
          { status: BookingStatus.pending, paymentReminderSentAt: null },
        ],
      },
      include: {
        event: { select: { id: true, name: true } },
        user: { select: { id: true, name: true, email: true } },
      },
    });
  }

  /**
   * Claims a reminder before it is sent, rather than recording it after.
   *
   * The sweep runs on an in-process cron, so every API instance runs it. The
   * old sequence was read `reminderSentAt`, send, then mark - which two
   * instances can interleave: both read null, both send, both mark, and the
   * user gets the notification twice. The idempotency flag was real but the
   * check and the write were not atomic.
   *
   * `updateMany` with the null in the `where` makes the claim itself the race
   * winner: the database applies it to one row or none, and the loser is told
   * `count: 0` and sends nothing. No lock and no Redis - the row already
   * carries the state, it just was not being read and written as one step.
   *
   * Returns which of the two flags this caller won, so it sends only those.
   */
  static async claimReminders(
    id: string,
    want: { reminder: boolean; paymentReminder: boolean },
  ): Promise<{ reminder: boolean; paymentReminder: boolean }> {
    const now = new Date();

    // Separately, because they are independently claimable: one instance may
    // win the reminder while another wins the payment nudge, and a combined
    // update would make the pair all-or-nothing.
    const reminder = want.reminder
      ? (
          await this.retiring(
            prisma.booking.updateMany({
              where: { id, reminderSentAt: null },
              data: { reminderSentAt: now },
            }),
          )
        ).count > 0
      : false;

    const paymentReminder = want.paymentReminder
      ? (
          await this.retiring(
            prisma.booking.updateMany({
              where: { id, paymentReminderSentAt: null },
              data: { paymentReminderSentAt: now },
            }),
          )
        ).count > 0
      : false;

    return { reminder, paymentReminder };
  }

  /** Still-pending (unpaid) bookings whose event has already started. */
  static async findOverdueUnpaid(before: Date) {
    return prisma.booking.findMany({
      where: {
        status: BookingStatus.pending,
        startAt: { lt: before },
      },
      include: {
        event: { select: { id: true, name: true } },
        user: { select: { id: true, name: true, email: true } },
      },
    });
  }

  /** A status change's answer: what the announcement and caller need. */
  private static findChanged(id: string) {
    return prisma.booking.findUniqueOrThrow({
      where: { id },
      include: {
        event: true,
        user: { select: { id: true, name: true, email: true } },
      },
    });
  }

  /**
   * Changes the status only while it is still in one of `from`, in one write.
   * Null when it isn't, and then nothing changed (api#553).
   */
  static async updateStatus(
    id: string,
    status: BookingStatus,
    from: readonly BookingStatus[] = OPEN_STATUSES,
    byCustomer = false,
  ) {
    const { count } = await this.retiring(
      prisma.booking.updateMany({
        where: { id, status: { in: [...from] } },
        data:
          byCustomer && status === BookingStatus.active
            ? customerConfirmation()
            : statusChange(status),
      }),
    );
    return count === 1 ? this.findChanged(id) : null;
  }

  static async confirmArrival(id: string) {
    return this.updateStatus(
      id,
      BookingStatus.active,
      ARRIVABLE_STATUSES,
      true,
    );
  }

  /** Checks a paid booking in and completes it, once. False if it lost. */
  static async checkIn(id: string) {
    const { count } = await this.retiring(
      prisma.booking.updateMany({
        where: { id, status: { in: [...COMPLETABLE_STATUSES] } },
        data: { checkedIn: true, ...statusChange(BookingStatus.completed) },
      }),
    );
    return count === 1;
  }
}
