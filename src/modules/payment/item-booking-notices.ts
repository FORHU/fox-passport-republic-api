import NotificationService from "../notifications/user-notification.service";

/**
 * The notices a gear or service booking sends (api#977): its Supplier is told
 * when it is paid and when the Citizen reports a problem, and both sides are
 * told how an admin ruled. Before this the Supplier only saw their list refresh
 * if the screen happened to be open.
 *
 * Every send is fire-and-forget: a failed notice must never undo a payment, a
 * dispute or a ruling that already went through (same as the cancellation
 * notice).
 */

type Kind = "asset" | "service";

type Notice = {
  userId: string | null | undefined;
  type: string;
  title: string;
  message: string;
  kind: Kind;
  bookingId: string;
};

// The fulfilment page both the Citizen and the Supplier open.
const linkFor = (kind: Kind, bookingId: string) =>
  `/booking/fulfillment/${kind}/${bookingId}`;

function send(n: Notice): void {
  if (!n.userId) return;
  NotificationService.create({
    userId: n.userId,
    type: n.type,
    title: n.title,
    message: n.message,
    metadata: { link: linkFor(n.kind, n.bookingId) },
  }).catch((e) => console.error(`Failed to create ${n.type} notification`, e));
}

/** The Supplier hears a booking of theirs was paid. */
export function noticeItemBookingPaid(
  kind: Kind,
  b: { id: string; ownerId?: string | null; name?: string | null },
): void {
  send({
    userId: b.ownerId,
    type: "item_booking_paid",
    title: "You have a new booking",
    message: `${b.name ?? "Your listing"} was booked and paid. Open it to see the date and details.`,
    kind,
    bookingId: b.id,
  });
}

/** The Citizen hears their booking lapsed because it wasn't paid (api#863). */
export function noticeItemBookingLapsed(
  kind: Kind,
  b: { id: string; userId: string; name?: string | null },
): void {
  send({
    userId: b.userId,
    type: "BOOKING_AUTO_CANCELLED",
    title: "Booking cancelled",
    message: `Your booking for ${b.name ?? "a listing"} was cancelled because it wasn't paid in time.`,
    kind,
    bookingId: b.id,
  });
}

/** The Supplier hears the Citizen reported a problem. */
export function noticeItemBookingDisputed(
  kind: Kind,
  b: { id: string; ownerId?: string | null; name?: string | null },
  reason?: string | null,
): void {
  const why = reason?.trim();
  send({
    userId: b.ownerId,
    type: "item_booking_disputed",
    title: "A Citizen reported a problem with a booking",
    message: `${b.name ?? "A booking"} was reported${why ? `: ${why}` : ""}. An admin will look at it and rule.`,
    kind,
    bookingId: b.id,
  });
}

/** Both sides hear which way an admin ruled. */
export function noticeItemBookingRuled(
  kind: Kind,
  b: {
    id: string;
    userId: string;
    ownerId?: string | null;
    name?: string | null;
  },
  forCustomer: boolean,
): void {
  const name = b.name ?? "The booking";
  send({
    userId: b.userId,
    type: "item_booking_dispute_settled",
    title: forCustomer
      ? "Your reported problem was ruled in your favour"
      : "Your reported problem was reviewed",
    message: forCustomer
      ? `${name}: an admin ruled for you. You are being refunded in full.`
      : `${name}: an admin reviewed it and ruled that the booking stands.`,
    kind,
    bookingId: b.id,
  });
  send({
    userId: b.ownerId,
    type: "item_booking_dispute_settled",
    title: forCustomer
      ? "A reported problem was ruled for the Citizen"
      : "A reported problem was ruled in your favour",
    message: forCustomer
      ? `${name}: an admin ruled for the Citizen, who is refunded in full.`
      : `${name}: an admin ruled that the booking stands.`,
    kind,
    bookingId: b.id,
  });
}
