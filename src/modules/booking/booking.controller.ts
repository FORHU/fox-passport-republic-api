import {
  sendAppError,
  sendFailure,
  sendServerError,
  sendClientError,
} from "../../utils/errors";
import { Request, Response } from "express";
import Joi from "joi";
import BookingDoorSvc from "./booking-door.service";
import BookingSvc from "./booking.service";
import {
  bookingBasics,
  bookingForDoor,
  bookingForViewer,
  guestForDoor,
  seesWholeBooking,
} from "./booking.view";
import BookingHostDeclineSvc from "./booking-host-decline.service";
import { AppError } from "../../utils/errors";
import RefundSvc from "../refund/refund.service";
import { totalPages } from "../../utils/pagination";
import { can } from "../../types/permissions";
import { priceJoi, quantityJoi } from "../../utils/limits";
import SupplierWithdrawalPriceSvc from "../event-template/supplier-withdrawal-price.service";

/** A query's comma-separated ids, each once, at most 100. */
const itemIdList = (text: string) =>
  [
    ...new Set(
      text
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean),
    ),
  ].slice(0, 100);

export default class BookingCtrl {
  static async getSupplierWithdrawalPriceReview(req: Request, res: Response) {
    try {
      const review = await SupplierWithdrawalPriceSvc.get(
        req.user!.userId,
        req.params.id,
      );
      return res.json({ success: true, data: review });
    } catch (e: unknown) {
      if (e instanceof AppError) {
        return res.status(e.status).json({
          success: false,
          message: e.message,
          ...(e.code ? { code: e.code } : {}),
        });
      }
      return sendServerError(res, e, { success: true });
    }
  }

  static async acceptSupplierWithdrawalPriceReview(
    req: Request,
    res: Response,
  ) {
    try {
      const result = await SupplierWithdrawalPriceSvc.accept(
        req.user!.userId,
        req.params.id,
      );
      return res.json({ success: true, data: result });
    } catch (e: unknown) {
      if (e instanceof AppError) {
        return res.status(e.status).json({
          success: false,
          message: e.message,
          ...(e.code ? { code: e.code } : {}),
        });
      }
      return sendServerError(res, e, { success: true });
    }
  }

  // BOOK FROM TEMPLATE — creates an Event + Booking in one shot for a logged-in client
  static async bookFromTemplate(req: Request, res: Response) {
    try {
      const schema = Joi.object({
        templateId: Joi.string().required(),
        guestCount: quantityJoi().required(),
        startAt: Joi.date().iso().required(),
        endAt: Joi.date().iso().required(),
        // IDs of optional template items the client chose to exclude
        excludedAssetIds: Joi.array().items(Joi.string()).optional(),
        excludedServiceIds: Joi.array().items(Joi.string()).optional(),
        excludedVenueIds: Joi.array().items(Joi.string()).optional(),
        // The total the person was shown, only ever compared (api#850).
        quotedTotal: Joi.number().min(0).optional(),
        // NOTE: totalAmount is intentionally NOT accepted here — it is always
        // computed server-side from the template's items + hostMarkupPercent +
        // platform fee. See docs/adr/0001-host-markup-and-server-computed-event-total.md
      });

      const { error, value } = schema.validate(req.body);
      if (error) return sendClientError(res, error, 400);

      const result = await BookingSvc.bookFromTemplate({
        userId: req.user!.userId,
        ...value,
      });

      return res.status(201).json({ success: true, data: result });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  // ADD AD-HOC MARKETPLACE ITEM — pre-payment, requires provider confirmation
  static async addAdHocItem(req: Request, res: Response) {
    try {
      const idempotencyKey = req.header("Idempotency-Key");
      if (!idempotencyKey) {
        return res.status(400).json({
          success: false,
          message: "Idempotency-Key header is required",
        });
      }

      const schema = Joi.object({
        kind: Joi.string().valid("asset", "service").required(),
        itemId: Joi.string().required(),
        quantity: quantityJoi().optional(),
      });
      const { error, value } = schema.validate(req.body);
      if (error) return sendClientError(res, error, 400);

      const result = await BookingSvc.addAdHocItem({
        bookingId: req.params.id,
        userId: req.user!.userId,
        idempotencyKey,
        ...value,
      });

      return res.status(201).json({ success: true, data: result });
    } catch (e: unknown) {
      if (e instanceof AppError) {
        return res.status(e.status).json({
          success: false,
          message: e.message,
          ...(e.code ? { code: e.code } : {}),
        });
      }
      return sendServerError(res, e, { success: true });
    }
  }

  /** GET /v1/bookings/:id/items/prices?kind=&itemIds=a,b&quantity= */
  static async previewAddedItems(req: Request, res: Response) {
    try {
      const { error, value } = Joi.object({
        kind: Joi.string().valid("asset", "service").required(),
        itemIds: Joi.string().max(5000).required(),
        quantity: quantityJoi().optional(),
      }).validate(req.query);
      if (error) return sendClientError(res, error, 400, { success: true });
      const itemIds = itemIdList(value.itemIds);
      const data = await BookingSvc.previewAddedItems({
        bookingId: req.params.id,
        userId: req.user!.userId,
        kind: value.kind,
        itemIds,
        quantity: value.quantity,
      });
      return res.status(200).json({ success: true, data });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  // CREATE BOOKING
  static async createBooking(req: Request, res: Response) {
    try {
      const schema = Joi.object({
        eventId: Joi.string().uuid().required(),
        guestCount: quantityJoi().required(),
        totalAmount: priceJoi().required(),
        attendees: Joi.array()
          .items(
            Joi.object({
              firstName: Joi.string().required(),
              lastName: Joi.string().required(),
              email: Joi.string().email().optional(),
              phone: Joi.string().optional(),
            }),
          )
          .optional(),
      });

      const { error, value } = schema.validate(req.body);
      if (error) {
        return sendClientError(res, error, 400);
      }

      const booking = await BookingSvc.createBooking({
        userId: req.user!.userId,
        ...value,
      });

      return res.status(201).json({ success: true, data: booking });
    } catch (e: unknown) {
      const error = e as Error;
      return sendClientError(res, error, 400, { success: true });
    }
  }

  // CREATE DRAFT (Step 1) — supports both event-based and direct venue booking
  static async createDraftBooking(req: Request, res: Response) {
    try {
      const schema = Joi.object({
        eventId: Joi.string().uuid().optional(),
        venueId: Joi.string().optional(),
        startDate: Joi.date()
          .iso()
          .when("venueId", { is: Joi.exist(), then: Joi.required() }),
        endDate: Joi.date()
          .iso()
          .when("venueId", { is: Joi.exist(), then: Joi.required() }),
        guestCount: quantityJoi().optional(),
        totalAmount: priceJoi().optional(),
        specialRequests: Joi.string().optional(),
        voucherCode: Joi.string().trim().uppercase().allow("").optional(),
        // The total the person was shown, only ever compared (api#850).
        quotedTotal: Joi.number().min(0).optional(),
      }).xor("venueId", "eventId");

      const { error, value } = schema.validate(req.body);
      if (error) return sendClientError(res, error, 400);

      const booking = await BookingSvc.createBooking({
        userId: req.user!.userId,
        ...value,
      });

      return res.status(201).json({ success: true, data: booking });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  // GET ALL BOOKINGS
  // GET AVAILABILITY — returns booked dates for a given templateId
  // Mirrors AssetBookingCtrl.previewPrice/ServiceBookingCtrl.previewPrice —
  // must be registered before the generic /:id routes.
  static async previewVenuePrice(req: Request, res: Response) {
    try {
      const schema = Joi.object({
        venueId: Joi.string().required(),
        startDate: Joi.date().iso().required(),
        endDate: Joi.date().iso().required(),
        guestCount: quantityJoi().default(1),
        voucherCode: Joi.string().trim().uppercase().allow("").optional(),
      });
      const { error, value } = schema.validate(req.query);
      if (error) return sendClientError(res, error, 400);

      const pricing = await BookingSvc.previewVenuePrice({
        ...value,
        userId: req.user!.userId,
      });
      return res.status(200).json({ success: true, data: pricing });
    } catch (e: unknown) {
      return sendFailure(res, e, 400, { success: true });
    }
  }

  // GET /bookings/package-price-preview?templateId=&startAt=&endAt=
  /** GET /v1/bookings/package-extra-prices?templateId=&kind=&itemIds=a,b&startAt=&endAt= */
  static async previewPackageExtras(req: Request, res: Response) {
    try {
      const { error, value } = Joi.object({
        templateId: Joi.string().required(),
        kind: Joi.string().valid("asset", "service").required(),
        itemIds: Joi.string().max(5000).required(),
        startAt: Joi.date().iso(),
        endAt: Joi.date().iso(),
      })
        .and("startAt", "endAt")
        .validate(req.query);
      if (error) return sendClientError(res, error, 400, { success: true });
      const data = await BookingSvc.previewPackageExtras({
        ...value,
        itemIds: itemIdList(value.itemIds),
      });
      return res.status(200).json({ success: true, data });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  // The excluded ids are comma-separated lists of the package's own lines, as
  // POST /bookings/from-template takes them.
  static async previewPackagePrice(req: Request, res: Response) {
    try {
      const ids = Joi.string().allow("").max(5000).optional();
      const schema = Joi.object({
        templateId: Joi.string().required(),
        startAt: Joi.date().iso().required(),
        endAt: Joi.date().iso().required(),
        excludedAssetIds: ids,
        excludedServiceIds: ids,
        excludedVenueIds: ids,
      });
      const { error, value } = schema.validate(req.query);
      if (error) return sendClientError(res, error, 400, { success: true });

      const list = (text?: string) =>
        (text ?? "")
          .split(",")
          .map((id) => id.trim())
          .filter(Boolean);
      const quote = await BookingSvc.previewPackagePrice({
        templateId: value.templateId,
        startAt: value.startAt,
        endAt: value.endAt,
        excludedAssetIds: list(value.excludedAssetIds),
        excludedServiceIds: list(value.excludedServiceIds),
        excludedVenueIds: list(value.excludedVenueIds),
      });
      return res.status(200).json({ success: true, data: quote });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  // Informational only — see BookingSvc.getScheduleConflicts. Must be
  // registered before the generic /:id routes.
  static async getScheduleConflicts(req: Request, res: Response) {
    try {
      const schema = Joi.object({
        startDate: Joi.date().iso().required(),
        endDate: Joi.date().iso().required(),
      });
      const { error, value } = schema.validate(req.query);
      if (error) return sendClientError(res, error, 400);

      const conflicts = await BookingSvc.getScheduleConflicts(
        req.user!.userId,
        new Date(value.startDate),
        new Date(value.endDate),
      );
      return res.status(200).json({ success: true, data: conflicts });
    } catch (e: unknown) {
      const error = e as Error;
      return sendClientError(res, error, 400, { success: true });
    }
  }

  static async getAvailability(req: Request, res: Response) {
    try {
      const { templateId } = req.query;
      if (!templateId || typeof templateId !== "string") {
        return res
          .status(400)
          .json({ success: false, message: "templateId is required" });
      }
      const availability = await BookingSvc.getAvailability(templateId);
      return res.status(200).json({ success: true, data: availability });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  // CANCEL CHECK — eligibility + refund estimate
  static async cancelCheck(req: Request, res: Response) {
    try {
      const schema = Joi.object({
        id: Joi.string().required(),
      });
      const { error, value } = schema.validate(req.params);
      if (error) return sendClientError(res, error, 400);

      const result = await RefundSvc.checkEligibility(
        value.id,
        req.user!.userId,
      );
      return res.status(200).json({ success: true, data: result });
    } catch (e: unknown) {
      const error = e as Error;
      return sendClientError(res, error, 400, { success: true });
    }
  }

  // CANCEL — citizen cancels booking + initiates Stripe refund
  static async cancelBooking(req: Request, res: Response) {
    try {
      const schema = Joi.object({
        id: Joi.string().required(),
      });
      const { error, value } = schema.validate(req.params);
      if (error) return sendClientError(res, error, 400);

      const result = await BookingSvc.cancelWithRefunds(
        value.id,
        req.user!.userId,
      );
      return res.status(200).json({ success: true, data: result });
    } catch (e: unknown) {
      const error = e as Error;
      return sendClientError(res, error, 400, { success: true });
    }
  }

  // DECLINE — the event's host leaves an unpaid booking they cannot attend
  static async hostDecline(req: Request, res: Response) {
    const schema = Joi.object({
      cause: Joi.string().valid("busy", "other").optional(),
    });
    const { error, value } = schema.validate(req.body ?? {});
    if (error) return sendClientError(res, error, 400);
    try {
      const result = await BookingHostDeclineSvc.decline(
        req.params.id as string,
        req.user!.userId,
        value.cause,
      );
      return res
        .status(200)
        .json({ success: true, data: bookingForViewer(result, req.user) });
    } catch (e: unknown) {
      if (e instanceof AppError) {
        return res
          .status(e.status)
          .json({ success: false, message: e.message, code: e.code });
      }
      const err = e as Error;
      return sendClientError(res, err, 400, { success: true });
    }
  }

  static async getAllBookings(req: Request, res: Response) {
    try {
      const limit = Math.min(Number(req.query.limit) || 4, 20);
      const page = Math.max(Number(req.query.page) || 1, 1);
      // The query object is passed whole and the service allow-lists it. It
      // used to be spread into a Prisma `where` directly, which handed the
      // caller arbitrary filter operators on an endpoint that also had no
      // authentication.
      const { bookings, total } = await BookingSvc.getAllBookings(
        req.query as Record<string, unknown>,
        page,
        limit,
        { userId: req.user?.userId, systemRole: req.user?.systemRole },
      );
      return res.status(200).json({
        success: true,
        data: bookings,
        pagination: {
          page,
          limit,
          total,
          totalPages: totalPages(total, limit),
        },
      });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  // GET ONE
  static async getBookingById(req: Request, res: Response) {
    try {
      const booking = await BookingSvc.getBookingForViewer(
        req.params.id,
        req.user,
      );
      return res.status(200).json({ success: true, data: booking });
    } catch (e: unknown) {
      const error = e as Error;
      return sendClientError(res, error, 404, { success: true });
    }
  }

  // FINALIZE GUESTS
  static async finalizeGuests(req: Request, res: Response) {
    try {
      const result = await BookingSvc.finalizeGuestList(
        req.params.id,
        req.user!.userId,
      );
      return res.status(200).json({ success: true, data: result });
    } catch (e: unknown) {
      return sendFailure(res, e, 400, { success: true });
    }
  }

  // REOPEN A CLOSED GUEST LIST
  static async reopenGuests(req: Request, res: Response) {
    try {
      const result = await BookingSvc.reopenGuestList(
        req.params.id,
        req.user!.userId,
      );
      return res.status(200).json({ success: true, data: result });
    } catch (e: unknown) {
      return sendFailure(res, e, 400, { success: true });
    }
  }

  // GET UPCOMING — dashboard upcoming events
  static async getUpcomingBookings(req: Request, res: Response) {
    try {
      const bookings = await BookingSvc.getUpcomingBookings(req.user!.userId);
      return res.status(200).json({ success: true, data: bookings });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  // GET USER BOOKINGS
  static async getUserBookings(req: Request, res: Response) {
    try {
      // The id in the path is the client's word for whose bookings these are;
      // the session decides whose it may be. Anyone could read anyone's list
      // by changing it, and the web asked with a stale stored id after an
      // account switch. Same rule as GET /asset/bookings and /service/bookings.
      if (
        req.params.userId !== req.user!.userId &&
        !can(req.user!, "bookings:read:all")
      ) {
        return res.status(403).json({
          success: false,
          message: "You can only list your own bookings",
        });
      }
      const limit = Math.min(Number(req.query.limit) || 4, 20);
      const page = Math.max(Number(req.query.page) || 1, 1);
      const { bookings, total } = await BookingSvc.getUserBookings(
        req.params.userId,
        page,
        limit,
        req.user!,
      );
      return res.status(200).json({
        success: true,
        data: bookings,
        pagination: {
          page,
          limit,
          total,
          totalPages: totalPages(total, limit),
        },
      });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  // CONFIRM BOOKING AFTER STRIPE PAYMENT
  static async confirmBooking(req: Request, res: Response) {
    try {
      const schema = Joi.object({
        amount: priceJoi().required(),
        method: Joi.string().required(),
        transactionId: Joi.string().required(),
      });

      const { error, value } = schema.validate(req.body);
      if (error) return sendClientError(res, error, 400);

      const result = await BookingSvc.confirmPayment(
        req.params.id,
        value,
        req.user!,
      );
      return res.status(200).json({ success: true, data: result });
    } catch (e: unknown) {
      // The app acts on the code: a payment that is given back isn't a booking.
      if (e instanceof AppError && e.code === "PAID_AFTER_CANCELLATION") {
        return sendAppError(res, e, { success: true });
      }
      const error = e as Error;
      return sendClientError(res, error, 400, { success: true });
    }
  }

  // PATCH STATUS — mirrors asset-booking.controller.ts:93-107
  static async updateStatus(req: Request, res: Response) {
    try {
      const schema = Joi.object({
        status: Joi.string()
          .valid("pending", "confirmed", "active", "completed", "cancelled")
          .required(),
      });

      const { error, value } = schema.validate(req.body);
      if (error) return sendClientError(res, error, 400, { success: true });

      const booking = await BookingSvc.updateStatus(
        req.params.id,
        value.status,
        req.user!.userId,
      );
      // The door may complete a booking, and doesn't see what it cost.
      const sales = await BookingSvc.salesSeenBy([booking], req.user);
      return res.status(200).json({
        success: true,
        data:
          sales.has(booking.eventId) || seesWholeBooking(booking, req.user)
            ? bookingForViewer(booking, req.user)
            : bookingBasics(booking),
      });
    } catch (e: unknown) {
      return sendFailure(res, e, 400, { success: true });
    }
  }

  // PATCH CONFIRM ARRIVAL — mirrors asset-booking.controller.ts:119-127
  static async confirmArrival(req: Request, res: Response) {
    try {
      const booking = await BookingSvc.confirmArrival(
        req.params.id,
        req.user!.userId,
      );
      return res.status(200).json({ success: true, data: booking });
    } catch (e: unknown) {
      const err = e as Error;
      return sendClientError(res, err, 400, { success: true });
    }
  }

  // CHECK IN BOOKING — host scans citizen's booking QR code at the event door
  static async checkInBooking(req: Request, res: Response) {
    try {
      const schema = Joi.object({ ticketCode: Joi.string().required() });
      const { error, value } = schema.validate(req.body);
      if (error) return sendClientError(res, error, 400);

      const result = await BookingSvc.checkInByTicketCode(
        value.ticketCode,
        req.user!.userId,
      );

      const { booking } = result;
      const sales = await BookingSvc.salesSeenBy(
        booking ? [booking] : [],
        req.user,
      );
      return res.status(200).json({
        success: true,
        data:
          booking &&
          bookingForDoor(booking, req.user, sales.has(booking.eventId)),
        payoutTriggered: result.payoutTriggered,
      });
    } catch (e: unknown) {
      if (e instanceof AppError) {
        return res
          .status(e.status)
          .json({ success: false, message: e.message });
      }
      // The settle path still signals with message text; these three are the
      // states it distinguishes.
      const msg = (e as Error).message;
      if (msg.includes("not the host"))
        return res.status(403).json({ success: false, message: msg });
      if (msg.includes("not confirmed/paid"))
        return res.status(400).json({ success: false, message: msg });
      if (msg.includes("not found"))
        return res.status(404).json({ success: false, message: msg });
      return res.status(500).json({ success: false, message: msg });
    }
  }

  // CHECK IN ATTENDEE — host scans QR code at the event
  static async checkInAttendee(req: Request, res: Response) {
    try {
      const schema = Joi.object({ ticketCode: Joi.string().required() });
      const { error, value } = schema.validate(req.body);
      if (error) return sendClientError(res, error, 400);

      const updated = await BookingSvc.checkInAttendeeByTicketCode(
        value.ticketCode,
        req.user!.userId,
      );

      return res.status(200).json({
        success: true,
        data: { bookingId: updated.bookingId, ...guestForDoor(updated) },
      });
    } catch (e: unknown) {
      if (e instanceof AppError) {
        return res
          .status(e.status)
          .json({ success: false, message: e.message });
      }
      return sendServerError(res, e, { success: true });
    }
  }

  // CHECK IN PERSON — the door scans a citizen's personal QR (api#605)
  static async checkInPerson(req: Request, res: Response) {
    try {
      const schema = Joi.object({
        personalCode: Joi.string().required(),
        eventId: Joi.string().uuid(),
        // A declined guest says yes at the door (api#605).
        changeAnswer: Joi.boolean(),
      });
      const { error, value } = schema.validate(req.body);
      if (error) return sendClientError(res, error, 400);

      const data = await BookingDoorSvc.checkInByPersonalCode(
        value.personalCode,
        req.user!.userId,
        value.eventId,
        value.changeAnswer === true,
      );
      return res.status(200).json({ success: true, data });
    } catch (e: unknown) {
      if (e instanceof AppError) {
        return res
          .status(e.status)
          .json({ success: false, code: e.code, message: e.message });
      }
      return sendServerError(res, e, { success: true });
    }
  }

  // APPEND ATTENDEES IN BULK (PUT)
  static async appendAttendees(req: Request, res: Response) {
    try {
      const schema = Joi.object({
        attendees: Joi.array()
          .items(
            Joi.object({
              firstName: Joi.string().required(),
              lastName: Joi.string().required(),
              email: Joi.string().email().optional(),
              phone: Joi.string().optional(),
            }),
          )
          .min(1)
          .required(),
      });

      const { error, value } = schema.validate(req.body);
      if (error) return sendClientError(res, error, 400);

      const results = await BookingSvc.addAttendees(
        req.params.id,
        value.attendees,
        req.user!.userId,
      );

      return res.status(200).json({ success: true, data: results });
    } catch (e: unknown) {
      return sendFailure(res, e, 400, { success: true });
    }
  }
}
