import { AppError } from "../../utils/errors";
import { announceToUser } from "../../infrastructure/socket/invalidate";
import AppointmentAccess from "../appointment/appointment.access";
import NotificationService from "../notifications/user-notification.service";
import { bookingLink } from "../../utils/notification-links";
import PersonalCodeRepo from "../personal-code/personal-code.repository";
import BookingRepo from "./booking.repository";
import BookingSvc, {
  BookingError,
  assertDoorOpen,
  GUEST_DOOR_CLOSES_AFTER_MS,
  GUEST_DOOR_OPENS_BEFORE_MS,
} from "./booking.service";

const CODE_SHAPE = /^[a-f0-9]{32}$/;

type Place = Awaited<ReturnType<typeof BookingRepo.findPersonPlaces>>[number];

const noSuchCode = () =>
  new AppError("This code was not found.", 404, "PERSONAL_CODE_NOT_FOUND");

const notHere = () =>
  new AppError("Not on an event here today", 404, "NOT_ON_AN_EVENT");

/** The same people the booking's own door check-in lets in (api#583). */
const mayCheckIn = (eventId: string, staffId: string) =>
  AppointmentAccess.canOnEvent(eventId, staffId, "booking:check-in");

/**
 * Door check-in by a citizen's personal code (api#605). Replaces the booking
 * code and the per-guest ticket codes.
 */
export default class BookingDoorSvc {
  /**
   * `eventId` is the event the staff member is working, when the app knows it.
   * Without it the person's own open event here is found; two at once come
   * back as a list to pick from, and none is "Not on an event here today".
   *
   * A guest who declined is stopped at the entrance, not let in: the door asks
   * them whether they have changed their mind, and only a scan sent again with
   * `changeAnswer` (their yes) accepts the invitation and checks them in. That
   * is where it is known who really came to say yes.
   */
  static async checkInByPersonalCode(
    personalCode: string,
    staffId: string,
    eventId?: string,
    changeAnswer = false,
  ) {
    if (!CODE_SHAPE.test(personalCode)) throw noSuchCode();
    const person = await PersonalCodeRepo.findPublicByCode(personalCode);
    if (!person) throw noSuchCode();

    let places: Place[];
    if (eventId) {
      if (!(await mayCheckIn(eventId, staffId))) {
        throw new AppError(
          "Unauthorized — you are not the host of this event",
          403,
        );
      }
      places = await BookingRepo.findPersonPlaces(person.id, { eventId });
      if (places.length === 0) {
        throw new AppError(
          "This person isn't on this event's list.",
          404,
          "NOT_ON_THE_LIST",
        );
      }
    } else {
      const now = Date.now();
      const open = await BookingRepo.findPersonPlaces(person.id, {
        from: new Date(now - GUEST_DOOR_CLOSES_AFTER_MS),
        to: new Date(now + GUEST_DOOR_OPENS_BEFORE_MS),
      });
      const allowed = new Map<string, boolean>();
      for (const p of open) {
        if (!allowed.has(p.eventId)) {
          allowed.set(p.eventId, await mayCheckIn(p.eventId, staffId));
        }
      }
      places = open.filter((p) => allowed.get(p.eventId));
      if (places.length === 0) throw notHere();

      const events = new Map(places.map((p) => [p.eventId, p]));
      if (events.size > 1) {
        return {
          status: "choose" as const,
          person: { name: person.name },
          choices: [...events.values()].map((p) => ({
            eventId: p.eventId,
            eventName: p.event?.name ?? null,
            startAt: p.startAt,
            endAt: p.endAt,
          })),
        };
      }
    }

    // One event now. If the person has more than one place on it, take one
    // not yet checked in first.
    const place =
      places.find((p) => !this.alreadyIn(p, person.id)) ?? places[0];
    assertDoorOpen(place);
    const asBooker = place.userId === person.id;
    if (this.alreadyIn(place, person.id)) {
      throw new BookingError("Already checked in", 409);
    }

    const attendee = asBooker ? undefined : place.attendees[0];
    if (attendee?.inviteStatus === "declined" && !changeAnswer) {
      return {
        status: "declined" as const,
        person: {
          name: person.name,
          photo: person.profile?.imgId ?? person.imgId ?? null,
        },
        event: { id: place.eventId, name: place.event?.name ?? null },
        bookingId: place.id,
      };
    }

    // The booking counts as attended as soon as anyone on it is in (and pays
    // out). Settled first and idempotent, so a refused repeat scan costs nothing.
    const settled = await BookingSvc.checkInAndSettle(place.id, staffId);

    if (asBooker) {
      if (!(await BookingRepo.markBookerCheckedIn(place.id))) {
        throw new BookingError("Already checked in", 409);
      }
    } else {
      const updated = await BookingRepo.markAttendeeCheckedIn(
        place.attendees[0].id,
        { acceptDeclined: changeAnswer },
      );
      if (!updated) throw new BookingError("Already checked in", 409);
      const { default: PassportSvc } =
        await import("../passport/passport.service");
      await PassportSvc.stampGuests(place.id);
    }

    announceToUser(staffId, "bookings");
    announceToUser(place.userId, "bookings");
    this.tellPerson(person.id, staffId, place);

    return {
      status: "checked_in" as const,
      person: {
        name: person.name,
        photo: person.profile?.imgId ?? person.imgId ?? null,
      },
      event: { id: place.eventId, name: place.event?.name ?? null },
      bookingId: place.id,
      role: asBooker ? ("booker" as const) : ("guest" as const),
      payoutTriggered: settled.payoutTriggered,
    };
  }

  /**
   * The person scanned is told who checked them in, on their own phone, so a
   * guest can tell the door team from a stranger. Never fails the check-in.
   */
  private static tellPerson(personId: string, staffId: string, place: Place) {
    if (personId === staffId) return;
    BookingRepo.findUserName(staffId)
      .then((staffName) =>
        NotificationService.create({
          userId: personId,
          type: "BOOKING_CHECKED_IN",
          title: "You're checked in",
          message: `${staffName ?? "The door team"} checked you in at ${
            place.event?.name ?? "the event"
          }.`,
          metadata: {
            bookingId: place.id,
            eventId: place.eventId,
            link: bookingLink(place.id),
          },
        }),
      )
      .catch((e) =>
        console.error(`${personId} was not told who checked them in`, e),
      );
  }

  private static alreadyIn(place: Place, personId: string) {
    return place.userId === personId
      ? place.bookerCheckedInAt !== null
      : place.attendees[0]?.checkedIn === true;
  }
}
