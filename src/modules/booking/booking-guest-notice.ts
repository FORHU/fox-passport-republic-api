import BookingRepo from "./booking.repository";
import NotificationService from "../notifications/user-notification.service";
import { bookingLink } from "../../utils/notification-links";
import { sendGuestEventCancelledEmail } from "../../utils/emails/cancellation";

const day = (d: Date) =>
  d.toLocaleDateString("en-PH", {
    timeZone: "Asia/Manila",
    dateStyle: "medium",
  });

/**
 * Tells everyone on a cancelled booking's guest list, people who joined a
 * public event included, so nobody turns up with a ticket that no longer
 * works. A guest with an account gets an in-app notice; one listed only by
 * email gets an email. Best effort: never fails the cancellation.
 */
export async function tellGuestsCancelled(
  bookingId: string,
  eventName: string,
  startAt: Date | null | undefined,
) {
  try {
    const guests = await BookingRepo.findGuestsToTell(bookingId);
    const on = startAt ? ` on ${day(startAt)}` : "";
    const results = await Promise.allSettled(
      guests.map((guest) => {
        if (guest.userId) {
          return NotificationService.create({
            userId: guest.userId,
            type: "BOOKING_CANCELLED_GUEST",
            title: "An event you're going to was cancelled",
            message: `${eventName}${on} was cancelled, so your ticket no longer works.`,
            metadata: { link: bookingLink(bookingId), bookingId },
          });
        }
        if (guest.email) {
          return sendGuestEventCancelledEmail({
            to: guest.email,
            firstName: guest.firstName,
            eventName,
            startDate: startAt ? startAt.toISOString() : null,
          });
        }
        return Promise.resolve();
      }),
    );
    for (const r of results) {
      if (r.status === "rejected") {
        console.error(
          `Guest cancellation notice failed (${bookingId})`,
          r.reason,
        );
      }
    }
  } catch (e) {
    console.error(`Couldn't tell the guests of booking ${bookingId}`, e);
  }
}
