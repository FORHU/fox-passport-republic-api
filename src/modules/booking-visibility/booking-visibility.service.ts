import { BookingStatus } from "@prisma/client";
import { AppError, notFound } from "../../utils/errors";
import BookingVisibilityRepo, {
  type BookingVisibilityRow,
  type PublicListingInput,
} from "./booking-visibility.repository";
import PublicAgreementSvc, {
  type ListingTerms,
} from "../public-agreement/public-agreement.service";
import PublicEventSvc from "../public-event/public-event.service";

const OPEN_STATUSES: BookingStatus[] = [
  BookingStatus.pending,
  BookingStatus.confirmed,
];

/**
 * Whether the citizen who booked wants their event private (the default) or
 * public, and what people would see (api#547). Only the choice is kept here:
 * nothing shows it to anyone else, and nobody can join.
 */
export default class BookingVisibilitySvc {
  static async get(bookingId: string, userId: string) {
    const booking = await BookingVisibilityRepo.find(bookingId);
    if (!booking) throw notFound("Booking");
    this.assertOwner(booking, userId);
    return this.toResponse(booking);
  }

  /** `listing` null makes it private. */
  static async set(
    bookingId: string,
    userId: string,
    listing: PublicListingInput | null,
  ) {
    let before: ListingTerms | null = null;
    const saved = await BookingVisibilityRepo.save(
      bookingId,
      listing,
      (booking) => {
        this.assertOwner(booking, userId);
        before = booking.publicListing;
        if (
          !OPEN_STATUSES.includes(booking.status) ||
          booking.startAt <= new Date()
        ) {
          throw new AppError("This booking can no longer be changed", 409);
        }
        const room = this.room(booking);
        if (listing && listing.openSpots > room) {
          throw new AppError(
            room < 1
              ? "Your guest list takes every place. Remove someone or book for more guests first."
              : `You can open up to ${room} spots: you booked for ${booking.guestCount} and ${booking._count.attendees} are on your guest list.`,
            409,
            "TOO_MANY_OPEN_SPOTS",
          );
        }
      },
    );
    // A new or changed public listing waits for the venue owner (and the
    // Event Foxer of a package) to agree (api#578).
    await PublicAgreementSvc.onListingSaved(bookingId, before, listing);
    // Turned private: the people who joined are asked whether they still go
    // (api#577). It never fails this change.
    if (!listing && before !== null)
      await PublicEventSvc.turnedPrivate(bookingId);
    return this.toResponse(saved);
  }

  /** Someone else's booking is not found, as in BookingSvc.getBookingForViewer. */
  private static assertOwner(booking: BookingVisibilityRow, userId: string) {
    if (booking.userId !== userId) throw notFound("Booking");
  }

  private static room(booking: BookingVisibilityRow) {
    return Math.max(0, booking.guestCount - booking._count.attendees);
  }

  private static toResponse(booking: BookingVisibilityRow) {
    const listing = booking.publicListing;
    return {
      visibility: listing ? ("public" as const) : ("private" as const),
      name: listing?.name ?? null,
      description: listing?.description ?? null,
      openSpots: listing?.openSpots ?? 0,
      maxOpenSpots: this.room(booking),
      // How many left it on their own; for the host only (api#601).
      leftCount: booking._count.publicDepartures,
    };
  }
}
