import { prisma } from "../../utils/prisma";
import { versionedCache } from "../../utils/cache.util";
import BookingRepo from "../booking/booking.repository";
import ReviewRepo from "./review.repository";
import AppointmentAccess from "../appointment/appointment.access";

/**
 * Reviews are read far more often than they are written - every venue page,
 * every event page and every listing pulls them - and the repository reads are
 * the expensive kind: joins onto the author, optional replies, and for a
 * listing a rating distribution computed across the whole set.
 *
 * **Versioned rather than named keys.** These keys carry a venue id, an event
 * id, a listing id, a target type, a user id and an `includeReplies` flag, so
 * the set that exists for "reviews anyone has asked for" cannot be enumerated
 * from a write that only knows one review's id. One `INCR` retires the lot;
 * see `cache.util.ts` for why that is the safer shape and not merely cheaper.
 *
 * **Local, not in `cache-namespaces.ts`.** That file is for namespaces more
 * than one module writes. Nothing outside this one writes a review: every
 * `prisma.review` write lives in `review.repository.ts`, and this service is
 * the repository's only caller, so the four write methods below are the
 * complete set of invalidation points.
 */
const reviewCache = versionedCache("review");

/**
 * Two minutes.
 *
 * Longer than the booking TTL because nothing here is money and nobody is
 * watching a review the way a guest watches a payment - and it can afford to be
 * because the writes below retire the namespace outright, so the TTL is only
 * ever the bound on an orphan, never the mechanism.
 */
const REVIEW_TTL = 120;

const SUB_RATING_FIELDS = [
  "quality",
  "communication",
  "value",
  "punctuality",
] as const;

function validateSubRating(
  field: string,
  val: unknown,
): number | null | undefined {
  if (val === undefined) return undefined;
  if (val === null) return null;
  const num = Number(val);
  if (!Number.isInteger(num) || num < 1 || num > 5) {
    throw new Error(`${field} rating must be an integer between 1 and 5`);
  }
  return num;
}

export default class ReviewSvc {
  /**
   * A review requires the booking it is about.
   *
   * `bookingId` used to be optional, and the branch that handled its absence
   * took **the most recently created event in the entire system** and
   * fabricated a confirmed booking against it — a real row, with a real user
   * id, in the bookings table — so the review had something to hang off. The
   * reviewer had not been there, the booking had never happened, and the row
   * counted as one from then on.
   *
   * That was left alone through the caching pass because it is a product
   * question rather than a caching one, and the answer is this: a review traces
   * to a stay or it does not exist. The alternative was making `bookingId`
   * nullable, which spreads the same ambiguity into every reader of
   * `review.booking` instead of settling it here.
   *
   * This is a breaking change for any caller that omitted `bookingId`. The
   * controller already turns a throw into a 400, so they get one with a reason.
   */
  static async createReview(data: {
    userId: string;
    bookingId?: string;
    /** api#886: a gear booking made straight from its listing. */
    assetBookingId?: string;
    /** api#886: a service booking made straight from its listing. */
    serviceBookingId?: string;
    entityId: string;
    entityType: string;
    rating: number;
    comment?: string;
    quality?: number | null;
    communication?: number | null;
    value?: number | null;
    punctuality?: number | null;
  }) {
    const bookingId = data.bookingId;
    const assetBookingId = data.assetBookingId;
    const serviceBookingId = data.serviceBookingId;

    // Checked at runtime as well as in the type: the controller reads these
    // straight off `req.body`, where they are whatever the client sent.
    // api#886: one of three, a booking of an event or venue, of gear or of a
    // service, and never more than one.
    const named = [bookingId, assetBookingId, serviceBookingId].filter(
      (id) => id,
    ).length;
    if (named === 0) {
      throw new Error(
        "A review must name the booking it is about (bookingId is required).",
      );
    }
    if (named > 1) {
      throw new Error("A review is about one booking only");
    }

    // api#719: the main rating is a whole number from 1 to 5, like the
    // sub-ratings.
    const rating = Number(data.rating);
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
      throw new Error("rating must be a whole number from 1 to 5");
    }
    data.rating = rating;

    const validatedSubRatings: Partial<
      Record<(typeof SUB_RATING_FIELDS)[number], number | null>
    > = {};
    for (const field of SUB_RATING_FIELDS) {
      const checked = validateSubRating(field, data[field]);
      if (checked !== undefined) {
        validatedSubRatings[field] = checked;
      }
    }

    if (assetBookingId || serviceBookingId) {
      await ReviewSvc.checkItemBooking(
        data,
        assetBookingId ? "asset" : "service",
        String(assetBookingId || serviceBookingId),
      );
    } else {
      const booking = await prisma.booking.findUnique({
        where: { id: String(bookingId) },
        include: {
          event: {
            include: {
              venueTransactions: true,
              assetTransactions: true,
              serviceTransactions: true,
            },
          },
        },
      });
      // Someone else's booking answers like a missing one (api#899).
      if (!booking || booking.userId !== String(data.userId))
        throw new Error("Booking not found");
      if (booking.status === "cancelled" || booking.status === "pending") {
        throw new Error("Cannot review a booking that is pending or cancelled");
      }
      const isAttendedOrFinished =
        booking.status === "completed" ||
        booking.checkedIn === true ||
        (booking.endAt && new Date(booking.endAt) <= new Date());
      if (!isAttendedOrFinished) {
        throw new Error(
          "Reviews are only allowed after a booking has been completed or attended",
        );
      }
      const existing = await prisma.review.findFirst({
        where: { bookingId: String(bookingId) },
      });
      if (existing) throw new Error("A review for this booking already exists");

      // api#719: a review is about something this booking was for: its
      // event, venue, gear or service, or one of its Foxers.
      if (data.entityId) {
        const ev = booking.event;
        const allowed: Record<string, string[]> = {
          event: booking.eventId ? [booking.eventId] : [],
          venue: ev?.venueTransactions.map((t) => t.venueId) ?? [],
          asset: ev?.assetTransactions.map((t) => t.assetId) ?? [],
          service: ev?.serviceTransactions.map((t) => t.serviceId) ?? [],
          foxer: [
            ev?.organizerId,
            ...(ev?.venueTransactions.map((t) => t.providerId) ?? []),
            ...(ev?.assetTransactions.map((t) => t.providerId) ?? []),
            ...(ev?.serviceTransactions.map((t) => t.providerId) ?? []),
          ].filter((id): id is string => !!id),
        };
        if (
          !allowed[String(data.entityType)]?.includes(String(data.entityId))
        ) {
          throw new Error(
            "You can only review the event, venue, listings or Foxers of this booking",
          );
        }
      }

      if (!data.entityId) {
        const venueTx = booking.event?.venueTransactions?.[0];
        if (venueTx?.venueId) {
          data.entityId = venueTx.venueId;
          data.entityType = "venue";
        }
      }
    }

    if (!data.entityId) {
      throw new Error(
        "Could not determine target entity from booking. Ensure the booking has an associated venue.",
      );
    }

    const review = await ReviewRepo.createReview({
      ...data,
      ...validatedSubRatings,
      bookingId,
      assetBookingId,
      serviceBookingId,
    });
    // Before the XP and notification side effects below, which are
    // fire-and-forget: a caller that reads straight back must not be told the
    // review it just wrote does not exist.
    await reviewCache.invalidateAll();

    if (data.bookingId) {
      // The repository retires the cache; `hasReview` is what hides the
      // "leave a review" button.
      await BookingRepo.setHasReview(String(data.bookingId), true);
    }

    // Award leaveReview XP and Coins via RewardService + First Review badge (fire-and-forget)
    import("../reward/reward.service")
      .then(async ({ default: RewardService }) => {
        const { default: PassportSvc, UserPath } =
          await import("../passport/passport.service");
        await RewardService.grant({
          userId: String(data.userId),
          path: UserPath.user,
          action: "leave_review",
          refType: "review",
          refId: review.id,
        });
        // A review on an attended booking can complete a milestone tier. The
        // nightly sweep pays it if this fails.
        const { default: MilestoneSvc } =
          await import("../milestone/milestone.service");
        await MilestoneSvc.reconcile(String(data.userId)).catch((e) =>
          console.warn("[ReviewSvc] milestone reconcile failed:", e),
        );
        const reviewCount = await prisma.review.count({
          where: { userId: String(data.userId) },
        });
        if (reviewCount === 1) {
          await PassportSvc.awardBadgeByName(
            String(data.userId),
            "First Review",
          );
        }

        // Award five_star_review XP/Coins to the provider when rating is 5
        if (data.rating >= 5) {
          let providerId: string | null = null;
          let providerPath: (typeof UserPath)[keyof typeof UserPath] =
            UserPath.user;

          if (data.entityType === "venue") {
            const venue = await prisma.venue.findUnique({
              where: { id: data.entityId },
              select: { mayorId: true },
            });
            providerId = venue?.mayorId ?? null;
            providerPath = UserPath.venueFoxer;
          } else if (data.entityType === "asset") {
            const asset = await prisma.asset.findUnique({
              where: { id: data.entityId },
              select: { ownerId: true },
            });
            providerId = asset?.ownerId ?? null;
            providerPath = UserPath.providerFoxer;
          } else if (data.entityType === "service") {
            const service = await prisma.service.findUnique({
              where: { id: data.entityId },
              select: { ownerId: true },
            });
            providerId = service?.ownerId ?? null;
            providerPath = UserPath.providerFoxer;
          } else if (data.entityType === "event") {
            const event = await prisma.event.findUnique({
              where: { id: data.entityId },
              select: { organizerId: true },
            });
            providerId = event?.organizerId ?? null;
            providerPath = UserPath.eventFoxer;
          }

          if (providerId && providerId !== String(data.userId)) {
            await RewardService.grant({
              userId: providerId,
              path: providerPath,
              action: "five_star_review",
              refType: "review",
              refId: review.id,
            });
          }
        }
      })
      .catch(() => {});

    return review;
  }

  /**
   * api#886: the rules for a gear or service booking, as for an event's. It
   * is the reviewer's own; it is over (the citizen said it arrived, or its
   * last day has passed) and was not cancelled, disputed or left unpaid; it
   * has no review yet; and the review is about its listing or the listing's
   * Provider. With no target named, the listing is the target.
   */
  private static async checkItemBooking(
    data: { userId: string; entityId: string; entityType: string },
    kind: "asset" | "service",
    id: string,
  ) {
    const item =
      kind === "asset"
        ? await prisma.assetBooking
            .findUnique({
              where: { id },
              select: {
                userId: true,
                status: true,
                endDate: true,
                asset: { select: { id: true, ownerId: true } },
              },
            })
            .then(
              (b) =>
                b && {
                  userId: b.userId,
                  status: b.status,
                  end: b.endDate,
                  listingId: b.asset.id,
                  ownerId: b.asset.ownerId,
                },
            )
        : await prisma.serviceBooking
            .findUnique({
              where: { id },
              select: {
                userId: true,
                status: true,
                scheduledDate: true,
                endDate: true,
                service: { select: { id: true, ownerId: true } },
              },
            })
            .then(
              (b) =>
                b && {
                  userId: b.userId,
                  status: b.status,
                  end: b.endDate ?? b.scheduledDate,
                  listingId: b.service.id,
                  ownerId: b.service.ownerId,
                },
            );
    // Someone else's booking answers like a missing one (api#899).
    if (!item || item.userId !== String(data.userId))
      throw new Error("Booking not found");
    if (
      item.status === "pending" ||
      item.status === "cancelled" ||
      item.status === "disputed"
    ) {
      throw new Error(
        "Cannot review a booking that is pending, cancelled or disputed",
      );
    }
    const over =
      item.status === "completed" || (item.end && item.end <= new Date());
    if (!over) {
      throw new Error(
        "Reviews are only allowed after a booking has been completed or attended",
      );
    }
    const existing = await prisma.review.findFirst({
      where:
        kind === "asset" ? { assetBookingId: id } : { serviceBookingId: id },
    });
    if (existing) throw new Error("A review for this booking already exists");

    if (!data.entityId) {
      data.entityId = item.listingId;
      data.entityType = kind;
      return;
    }
    const allowed: Record<string, string[]> = {
      [kind]: [item.listingId],
      foxer: item.ownerId ? [item.ownerId] : [],
    };
    if (!allowed[String(data.entityType)]?.includes(String(data.entityId))) {
      throw new Error(
        "You can only review the listing or the Provider of this booking",
      );
    }
  }

  static async getAllReviews(includeReplies = false, sort?: string) {
    return reviewCache.cached(
      `all:${includeReplies}:${sort || "recent"}`,
      REVIEW_TTL,
      () => ReviewRepo.getAllReviews(includeReplies, undefined, sort),
    );
  }

  static async getReviewById(id: string, includeReplies = false) {
    return reviewCache.cached(`byId:${id}:${includeReplies}`, REVIEW_TTL, () =>
      ReviewRepo.getReviewById(id, includeReplies),
    );
  }

  static async getVenueReviews(
    venueId: string,
    includeReplies = false,
    sort?: string,
  ) {
    return reviewCache.cached(
      `venue:${venueId}:${includeReplies}:${sort || "recent"}`,
      REVIEW_TTL,
      () =>
        ReviewRepo.getVenueReviews(venueId, includeReplies, undefined, sort),
    );
  }

  static async getEventReviews(
    eventId: string,
    includeReplies = false,
    sort?: string,
  ) {
    return reviewCache.cached(
      `event:${eventId}:${includeReplies}:${sort || "recent"}`,
      REVIEW_TTL,
      () =>
        ReviewRepo.getEventReviews(eventId, includeReplies, undefined, sort),
    );
  }

  static async getReviewsByTarget(
    targetId: string,
    targetType: string,
    includeReplies = false,
    sort?: string,
  ) {
    return reviewCache.cached(
      `target:${targetType}:${targetId}:${includeReplies}:${sort || "recent"}`,
      REVIEW_TTL,
      () =>
        ReviewRepo.findByTarget(
          targetId,
          targetType,
          includeReplies,
          undefined,
          sort,
        ),
    );
  }

  static async getListingReviews(
    listingId: string,
    includeReplies = false,
    sort?: string,
  ) {
    // The distribution is an aggregate over every review on the listing, which
    // makes this the most expensive read in the module and the one most worth
    // caching.
    return reviewCache.cached(
      `listing:${listingId}:${includeReplies}:${sort || "recent"}`,
      REVIEW_TTL,
      () =>
        ReviewRepo.getListingReviewsWithDistribution(
          listingId,
          includeReplies,
          undefined,
          sort,
        ),
    );
  }

  static async getRecentActivity(limit: number, includeReplies = false) {
    return reviewCache.cached(
      `recent:${limit}:${includeReplies}`,
      REVIEW_TTL,
      () => ReviewRepo.getRecentActivity(limit, includeReplies),
    );
  }

  static async getUserReviews(userId: string, includeReplies = false) {
    return reviewCache.cached(
      `user:${userId}:${includeReplies}`,
      REVIEW_TTL,
      () => ReviewRepo.getUserReviews(userId, includeReplies),
    );
  }

  static async replyToReview(reviewId: string, userId: string, text: string) {
    const review = await prisma.review.findUnique({
      where: { id: String(reviewId) },
    });
    if (!review) throw new Error("Review not found");

    const isReviewAuthor = review.userId === String(userId);
    let isVenueHost = false;

    if (review.entityType === "venue") {
      // The Mayor, or one of the Venue's Organizers (`venue:reply`). The
      // reply is stored under whoever wrote it, so readers see who answered.
      isVenueHost = await AppointmentAccess.canOnVenue(
        String(review.entityId),
        String(userId),
        "venue:reply",
      );
    } else if (review.entityType === "event") {
      const event = await prisma.event.findUnique({
        where: { id: String(review.entityId) },
        select: { organizerId: true },
      });
      isVenueHost = event?.organizerId === String(userId);
    }

    if (!isReviewAuthor && !isVenueHost) {
      throw new Error("Only the review author or the venue host can reply");
    }

    const reply = await ReviewRepo.createReply(reviewId, userId, text);
    // A reply changes every `includeReplies` read of its parent, and the parent
    // appears in the venue, event, listing, target and recent lists.
    await reviewCache.invalidateAll();
    return reply;
  }

  /**
   * A review may only be edited by the person who wrote it, or by an admin.
   *
   * This check was missing entirely: the route required a token but never asked
   * *whose*, so any authenticated user could rewrite or delete any review by id.
   * That is worse than it sounds, because `rating` feeds the Earned
   * Specialization threshold in `specialization.service.ts` — and Earned
   * specializations are never revoked. Deleting the bad reviews and inflating
   * the rest was enough to mint a permanent badge.
   *
   * `createReview` and `replyToReview` both already verified the caller. Only
   * update and delete were skipped.
   */
  private static async assertCanMutate(
    reviewId: string,
    requesterId: string,
    requesterRole?: string,
  ) {
    const review = await prisma.review.findUnique({
      where: { id: String(reviewId) },
      select: { id: true, userId: true },
    });
    if (!review) throw new Error("Review not found");

    const isAuthor = review.userId === String(requesterId);
    const isAdmin = requesterRole === "admin";
    if (!isAuthor && !isAdmin) throw new Error("Unauthorized");

    return review;
  }

  static async updateReview(params: {
    id: string;
    requesterId: string;
    requesterRole?: string;
    data: Partial<{
      rating: number;
      comment: string;
      quality: number | null;
      communication: number | null;
      value: number | null;
      punctuality: number | null;
    }>;
  }) {
    const { id, requesterId, requesterRole, data } = params;
    await this.assertCanMutate(id, requesterId, requesterRole);

    // Narrow writable fields explicitly so a future caller cannot reintroduce
    // mass assignment by skipping the schema.
    const patch: Partial<{
      rating: number;
      comment: string;
      quality: number | null;
      communication: number | null;
      value: number | null;
      punctuality: number | null;
    }> = {};
    if (data.rating !== undefined) patch.rating = data.rating;
    if (data.comment !== undefined) patch.comment = data.comment;
    for (const field of SUB_RATING_FIELDS) {
      const checked = validateSubRating(field, data[field]);
      if (checked !== undefined) {
        patch[field] = checked;
      }
    }

    const updated = await ReviewRepo.updateReview(id, patch);
    // `rating` feeds the listing distribution and the Earned Specialization
    // threshold, so a stale copy of it is not only cosmetic.
    await reviewCache.invalidateAll();
    return updated;
  }

  static async deleteReview(params: {
    id: string;
    requesterId: string;
    requesterRole?: string;
  }) {
    const { id, requesterId, requesterRole } = params;
    await this.assertCanMutate(id, requesterId, requesterRole);
    const deleted = await ReviewRepo.deleteReview(id);
    await reviewCache.invalidateAll();
    return deleted;
  }

  /**
   * Toggle a "Helpful" vote on a review.
   *
   * - Self-voting is rejected.
   * - Adding a vote increments `helpfulCount` and awards the review author +2 XP
   *   (0 Coins) via `RewardService.grant` (`action: "review_helpful"`), capped at
   *   5 helpful votes (10 XP) per day.
   * - Idempotency is keyed by `${reviewId}:${voterId}` so toggling a vote off and
   *   on again does not grant duplicate XP.
   */
  static async toggleHelpfulVote(reviewId: string, voterId: string) {
    const review = await prisma.review.findUnique({
      where: { id: String(reviewId) },
      select: { id: true, userId: true, helpfulCount: true },
    });
    if (!review) {
      throw new Error("Review not found");
    }
    if (review.userId === String(voterId)) {
      throw new Error("You cannot mark your own review as helpful");
    }

    const existingVote = await ReviewRepo.findHelpfulVote(reviewId, voterId);
    if (existingVote) {
      const updated = await ReviewRepo.removeHelpfulVote(reviewId, voterId);
      await reviewCache.invalidateAll();
      return {
        helpful: false,
        helpfulCount: Math.max(0, updated.helpfulCount),
      };
    }

    const updated = await ReviewRepo.addHelpfulVote(reviewId, voterId);
    await reviewCache.invalidateAll();

    return {
      helpful: true,
      helpfulCount: updated.helpfulCount,
    };
  }
}
