import { EventStatus } from "@prisma/client";
import { prisma, AppTransactionClient } from "../../utils/prisma";
import EventRequestRepo from "./event-request.repository";
import {
  bookingForViewer,
  withoutDeclineReasons,
} from "../booking/booking.view";
import EventTemplateRepo from "../event-template/event-template.repository";
import EventTemplateSvc from "../event-template/event-template.service";
import PricingSvc from "../pricing/pricing.service";
import { breakdownTotals } from "../pricing/event-breakdown";
import { can } from "../../types/permissions";
import { notFound } from "../../utils/errors";
import { hasLocation, venueRequired } from "../event-template/package-venue";
import { sendApprovedEmail } from "../../utils/emails/approved";
import AppointmentAccess from "../appointment/appointment.access";
import NotificationService from "../notifications/user-notification.service";
import { announceAdminQueueChanged } from "../../infrastructure/socket/invalidate";

export default class EventRequestSvc {
  /** What a request for this package costs on these dates, before it is made. */
  static async pricePackageRequest(
    templateId: string,
    dates: { startAt: Date; endAt: Date },
  ) {
    const template = await EventTemplateRepo.findTemplateById(templateId);
    if (!template) throw notFound("Event template");
    return this.pricePackage(template, dates);
  }

  private static async pricePackage(
    template: NonNullable<
      Awaited<ReturnType<typeof EventTemplateRepo.findTemplateById>>
    >,
    { startAt, endAt }: { startAt: Date; endAt: Date },
  ) {
    const commissionPct = EventTemplateSvc.ownerCommissionPct(template);
    const breakdown = await PricingSvc.calculatePackageBreakdown({
      template,
      commissionPct,
      eventFoxerId: template.ownerId,
      startAt,
      endAt,
      billing: template.billing,
      eventPrice: template.eventPrice,
    });
    return { breakdown, commissionPct };
  }

  /** A client's request for a package: it names where it will be held. */
  static async requestPackage(
    data: Parameters<typeof EventRequestSvc.spawnRequestFromTemplate>[0],
  ) {
    const template = await EventTemplateRepo.findTemplateById(data.templateId);
    if (!template) throw notFound("Event template");
    if (!hasLocation(template.templateVenues, template.place)) {
      throw venueRequired(
        "This package has no venue or place yet, so it can't be booked.",
      );
    }
    return this.spawnRequestFromTemplate(data);
  }

  static async spawnRequestFromTemplate(
    data: {
      clientId: string;
      templateId: string;
      name: string;
      description: string;
      startAt: Date;
      endAt: Date;
      guestCount: number;
      totalAmount?: number;
    },
    tx: AppTransactionClient = prisma,
  ) {
    // 1. Fetch Template
    // Through `tx`: the match flow creates the template in this same
    // transaction, invisible to the bare client until it commits (api#465).
    const template = await EventTemplateRepo.findTemplateById(
      data.templateId,
      tx,
    );
    if (!template) throw notFound("Event template");

    // Priced by the server from the template's Foxers (#264 T9.1), never
    // from data.totalAmount: a client used to set the price of a request
    // with no items itself. A request with no Foxers yet costs nothing until
    // the EventFoxer adds them (Q6). The EventFoxer's rate is stored on the
    // Event, so this price never moves when they change it later.
    const { breakdown, commissionPct } = await this.pricePackage(
      template,
      data,
    );
    const {
      totalAmount,
      itemsTotal,
      hostMarkupAmount,
      platformFeeAmount,
      processingFeeAmount,
    } = breakdownTotals(breakdown);

    // 2. Create Event without transactions (will be created after confirmation)
    return EventRequestRepo.create(
      {
        client: { connect: { id: data.clientId } },
        host: { connect: { id: template.ownerId } },
        template: { connect: { id: data.templateId } },
        // Held where its package is: a Place, or its venue line (api#520).
        ...(template.placeId
          ? { place: { connect: { id: template.placeId } } }
          : {}),
        name: data.name,
        description: data.description,
        eventCategory: template.category,
        startAt: data.startAt,
        endAt: data.endAt,
        guestCount: data.guestCount,
        totalAmount,
        itemsTotal,
        hostMarkupAmount,
        platformFeeAmount,
        processingFeeAmount,
        commissionPct,
        ...(breakdown.feePolicyId && {
          feePolicy: { connect: { id: breakdown.feePolicyId } },
        }),
        // As booked, so changing the package never reprices it (api#858).
        packageBilling: template.billing,
        packagePrice:
          template.billing === "per_event" ? template.eventPrice : null,
        targetCity: template.targetCity ?? undefined,
        targetState: template.targetState ?? undefined,
        targetCountry: template.targetCountry ?? undefined,
      },
      tx,
    );
  }

  static async approveRequest(id: string, userId: string, systemRole: string) {
    const request = await EventRequestRepo.findById(id);
    if (!request) throw new Error("Request not found");

    // Only assigned host or admin can approve
    if (request.organizerId !== userId && !can(systemRole, "queue:read")) {
      throw new Error(
        "Unauthorized: Only the assigned host can approve this request",
      );
    }
    if (!(await EventRequestRepo.hasVenue(id))) {
      throw venueRequired(
        "This event has no venue or place, so it can't be approved.",
      );
    }

    const updated = await EventRequestRepo.updateRequestStatus(id, "approved");

    // The decision email was sent from the controller, which re-fetched the
    // event to find the host's address - a second query for a row this method
    // has already loaded. Fire-and-forget: a mail provider having a bad minute
    // must not fail an approval that is already committed.
    if (request.host?.email) {
      try {
        sendApprovedEmail({
          to: request.host.email,
          entityName: request.name,
          entityType: "Event",
        });
      } catch (emailErr) {
        console.error("Failed to send approval email:", emailErr);
      }
    }

    return updated;
  }

  static async rejectRequest(
    id: string,
    reason: string | undefined,
    userId: string,
    systemRole: string,
  ) {
    const request = await EventRequestRepo.findById(id);
    if (!request) throw new Error("Request not found");
    if (!can(systemRole, "queue:decide"))
      throw new Error("Unauthorized: Only admins can reject requests");

    const updated = await EventRequestRepo.rejectRequest(id, reason);

    return updated;
  }

  /**
   * An Event's status follows its bookings, so nobody has to mark it. It used
   * to change only through `PATCH /event-requests/:id/complete`, which nothing
   * called, so every Event stayed `pending` for good and Organizers never got
   * their completion XP.
   *
   *   every booking cancelled               -> cancelled
   *   every booking completed or cancelled  -> completed (check-in settles a booking)
   *   any booking checked in                -> ongoing
   *
   * Forward only: a finished Event is never reopened. The status change is one
   * conditional write, so only the call that actually moves the Event to
   * `completed` pays its XP. Called after a booking changes; never throws, so
   * it can't fail the booking change that triggered it.
   */
  static async syncStatusFromBookings(eventId: string) {
    try {
      const bookings = await EventRequestRepo.bookingStatuses(eventId);
      if (bookings.length === 0) return;

      const done = (s: string) => s === "completed" || s === "cancelled";
      let next: EventStatus | null = null;
      if (bookings.every((b) => b.status === "cancelled")) {
        next = EventStatus.cancelled;
      } else if (bookings.every((b) => done(b.status))) {
        next = EventStatus.completed;
      } else if (bookings.some((b) => b.checkedIn)) {
        next = EventStatus.ongoing;
      }
      if (!next) return;

      const from: EventStatus[] =
        next === EventStatus.ongoing
          ? [EventStatus.draft, EventStatus.pending]
          : [EventStatus.draft, EventStatus.pending, EventStatus.ongoing];
      const moved = await EventRequestRepo.advanceStatus(eventId, from, next);
      if (moved && next === EventStatus.completed) {
        await this.onCompleted(eventId);
      }
    } catch (e) {
      console.error(`Event status sync failed for ${eventId}`, e);
    }
  }

  /**
   * Runs daily (jobs/unattended-events.job.ts). An Event that ended with
   * bookings and nobody checked in is flagged for review, once, and its Event
   * Foxer told. Its status is left alone: no completion XP, payouts or
   * refunds follow from it. A person settles it. Several API instances run
   * the job at once, so the flag is claimed before anyone is told.
   */
  static async flagUnattendedPast(now = new Date()) {
    const events = await EventRequestRepo.findUnattendedPast(now);
    let flagged = 0;
    for (const event of events) {
      if (!(await EventRequestRepo.claimReviewFlag(event.id, now))) continue;
      flagged++;
      await NotificationService.create({
        userId: event.organizerId,
        type: "EVENT_NEEDS_REVIEW",
        title: "Event needs review",
        message: `${event.name} has ended and nobody was checked in. It stays open until it's reviewed.`,
        metadata: { link: "/creator-dashboard/events", eventId: event.id },
      }).catch((e) =>
        console.error(`Failed to notify review flag for event ${event.id}`, e),
      );
    }
    if (flagged > 0) announceAdminQueueChanged();
    return flagged;
  }

  /** Flagged Events not yet settled, for the admin review list. */
  static async findNeedingReview() {
    return EventRequestRepo.findNeedingReview();
  }

  private static async onCompleted(eventId: string) {
    // Host Master badge for the Event Foxer who organised it. XP is retired
    // (requirements/xp-and-coins.md). The conditional write in
    // syncStatusFromBookings is what makes this run once.
    const event = await EventRequestRepo.findById(eventId);
    const organizerId = event?.organizerId;
    if (organizerId) {
      import("../passport/passport.service")
        .then(async ({ default: PassportSvc }) => {
          // Milestone badge: Host Master (50+ hosted events)
          const completedCount =
            await EventRequestRepo.countCompletedEventsByOrganizer(organizerId);
          if (completedCount >= 50) {
            await PassportSvc.awardBadgeByName(organizerId, "Host Master");
          }
        })
        .catch(() => {});
    }
  }

  static async getMyRequests(clientId: string) {
    return EventRequestRepo.findAll({ clientId });
  }

  /**
   * One Event's full record — its bookings, and every supplier transaction
   * with its price. Used by the event page's line-items panel, which the
   * route (`GET /event-requests/:id`) used to hand to anyone signed in,
   * regardless of that Event.
   *
   * Who may see it: the client who booked it, its Owner, an admin, and an
   * Organizer with `event:view-sales` (the same read-only set that already
   * covers the Event's bookings elsewhere).
   */
  static async getRequestById(
    id: string,
    viewer?: { userId?: string; systemRole?: string },
  ) {
    const request = await EventRequestRepo.findById(id);
    if (!request) throw new Error("Request not found");

    const userId = viewer?.userId;
    const allowed =
      !!userId &&
      (request.clientId === userId ||
        request.organizerId === userId ||
        can(viewer?.systemRole, "bookings:read:all") ||
        (await AppointmentAccess.canOnEvent(id, userId, "event:view-sales")));
    if (!allowed) throw new Error("Request not found");

    // Each booking's ticket is its own citizen's (api#552).
    return {
      ...withoutDeclineReasons(request, request.organizerId, viewer),
      bookings: request.bookings.map((b) => bookingForViewer(b, viewer)),
    };
  }

  /**
   * Every event request, for the admin console. Gated on `queue:read`.
   *
   * Pass-through. It exists so controllers reach the data layer through a
   * service, which `tools/validate-architecture.mjs` enforces.
   */
  static async findAllAdmin(filters?: { requestStatus?: string }) {
    return EventRequestRepo.findAllAdmin(filters);
  }

  /**
   * Approved event requests, for admins only (api#478).
   *
   * Pass-through. It exists so controllers reach the data layer through a
   * service, which `tools/validate-architecture.mjs` enforces.
   */
  static async findAllApproved() {
    return EventRequestRepo.findAllApproved();
  }
}
