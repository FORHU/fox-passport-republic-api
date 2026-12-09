import BookingRepo from "./booking.repository";
import NotificationService from "../notifications/user-notification.service";
import { bookingLink } from "../../utils/notification-links";
import EmailOutboxSvc, {
  OutboxEmail,
} from "../email-outbox/email-outbox.service";

const day = (d: Date) =>
  d.toLocaleDateString("en-PH", {
    timeZone: "Asia/Manila",
    dateStyle: "medium",
  });

type GuestNotice = {
  type: string;
  title: string;
  message: string;
  /** The email for a guest listed only by email, sent through the outbox. */
  email: (to: string, firstName: string) => OutboxEmail;
};

/**
 * Tells everyone on a booking's guest list, people who joined a public event
 * included: an in-app notice for a guest with an account, an email for one
 * listed only by email, written to the outbox so it is retried until it goes
 * out (api#570). Best effort: never fails the change that caused it.
 */
async function tellGuests(bookingId: string, notice: GuestNotice) {
  try {
    const guests = await BookingRepo.findGuestsToTell(bookingId);
    const emails = guests.flatMap((g) =>
      !g.userId && g.email ? [notice.email(g.email, g.firstName)] : [],
    );
    const results = await Promise.allSettled([
      // The emails and the in-app notices don't wait on each other's failures.
      emails.length > 0 ? EmailOutboxSvc.enqueue(emails) : Promise.resolve(0),
      ...guests.map((guest) => {
        if (guest.userId) {
          return NotificationService.create({
            userId: guest.userId,
            type: notice.type,
            title: notice.title,
            message: notice.message,
            metadata: { link: bookingLink(bookingId), bookingId },
          });
        }
        return Promise.resolve();
      }),
    ]);
    for (const r of results) {
      if (r.status === "rejected") {
        console.error(
          `Guest notice ${notice.type} failed (${bookingId})`,
          r.reason,
        );
      }
    }
  } catch (e) {
    console.error(`Couldn't tell the guests of booking ${bookingId}`, e);
  }
}

/**
 * The booking was cancelled (api#585), so nobody turns up with a ticket that
 * no longer works.
 */
export async function tellGuestsCancelled(
  bookingId: string,
  eventName: string,
  startAt: Date | null | undefined,
) {
  const on = startAt ? ` on ${day(startAt)}` : "";
  await tellGuests(bookingId, {
    type: "BOOKING_CANCELLED_GUEST",
    title: "An event you're going to was cancelled",
    message: `${eventName}${on} was cancelled, so your ticket no longer works.`,
    email: (to, firstName) => ({
      kind: "guest_event_cancelled",
      to,
      dedupeKey: `guest_event_cancelled:${bookingId}:${to.toLowerCase()}`,
      data: {
        firstName,
        eventName,
        startDate: startAt ? startAt.toISOString() : null,
      },
    }),
  });
}

/**
 * The booking moved to a new date (api#588), so nobody turns up on the old
 * one. The ticket stays the same.
 */
export async function tellGuestsNewDate(
  bookingId: string,
  eventName: string,
  startAt: Date,
) {
  await tellGuests(bookingId, {
    type: "BOOKING_DATE_CHANGED_GUEST",
    title: "An event you're going to has a new date",
    message: `${eventName} moved to ${day(startAt)}. Your ticket still works.`,
    email: (to, firstName) => ({
      kind: "guest_event_moved",
      to,
      dedupeKey: `guest_event_moved:${bookingId}:${to.toLowerCase()}:${startAt.toISOString()}`,
      data: { firstName, eventName, startDate: startAt.toISOString() },
    }),
  });
}
