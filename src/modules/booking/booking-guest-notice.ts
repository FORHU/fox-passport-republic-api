import BookingRepo from "./booking.repository";
import NotificationService from "../notifications/user-notification.service";
import { bookingLink } from "../../utils/notification-links";
import {
  sendGuestEventCancelledEmail,
  sendGuestEventMovedEmail,
} from "../../utils/emails/cancellation";

const day = (d: Date) =>
  d.toLocaleDateString("en-PH", {
    timeZone: "Asia/Manila",
    dateStyle: "medium",
  });

type GuestNotice = {
  type: string;
  title: string;
  message: string;
  email: (to: string, firstName: string) => Promise<boolean>;
};

/**
 * Tells everyone on a booking's guest list, people who joined a public event
 * included: an in-app notice for a guest with an account, an email for one
 * listed only by email. Best effort: never fails the change that caused it.
 */
async function tellGuests(bookingId: string, notice: GuestNotice) {
  try {
    const guests = await BookingRepo.findGuestsToTell(bookingId);
    const results = await Promise.allSettled(
      guests.map((guest) => {
        if (guest.userId) {
          return NotificationService.create({
            userId: guest.userId,
            type: notice.type,
            title: notice.title,
            message: notice.message,
            metadata: { link: bookingLink(bookingId), bookingId },
          });
        }
        if (guest.email) return notice.email(guest.email, guest.firstName);
        return Promise.resolve();
      }),
    );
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
    email: (to, firstName) =>
      sendGuestEventCancelledEmail({
        to,
        firstName,
        eventName,
        startDate: startAt ? startAt.toISOString() : null,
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
    email: (to, firstName) =>
      sendGuestEventMovedEmail({
        to,
        firstName,
        eventName,
        startDate: startAt.toISOString(),
      }),
  });
}
