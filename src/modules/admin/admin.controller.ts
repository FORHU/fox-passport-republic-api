import { Request, Response } from "express";
import BookingRefundSvc from "../refund/booking-refund.service";
import OutsideRefundSvc from "../refund/outside-refund.service";
import AdminSvc from "./admin.service";
import {
  VenueStatus,
  AssetStatus,
  ServiceStatus,
  EventTemplateStatus,
  Prisma,
} from "@prisma/client";
import { toEnum } from "../../utils/enums";
import EventRequestSvc from "../event-request/event-request.service";
import BookingSvc from "../booking/booking.service";
import VenueSvc from "../venue/venue.service";
import AssetSvc from "../asset/asset.service";
import ServiceSvc from "../service/service.service";
import RefundSvc from "../refund/refund.service";
import Joi from "joi";
import {
  AppError,
  sendFailure,
  sendServerError,
  sendClientError,
} from "../../utils/errors";
import RoleAssignmentSvc, {
  RoleAssignmentError,
} from "./role-assignment.service";

/**
 * `?page` and `?limit` off the query string, as numbers or as nothing.
 *
 * Genuinely HTTP - turning strings into numbers - so it stays here. The
 * clamping is not: what counts as a sane page is the repository's business, and
 * `queuePage` does it there, because the service has to cache on the clamped
 * values rather than on whatever arrived.
 */
function paging(req: Request) {
  const { page, limit } = req.query as { page?: string; limit?: string };
  return {
    page: page ? Number(page) : undefined,
    limit: limit ? Number(limit) : undefined,
  };
}

/**
 * Why an admin changed someone's roles (api#608), recorded in the audit log.
 * Optional for now so the current admin screen keeps working; app#476 makes
 * the screen ask for it, then the API will require it.
 */
const ADMIN_REASON = Joi.string().trim().max(500).allow("").optional();

export default class AdminCtrl {
  // ─── ROLE ASSIGNMENT ─────────────────────────────────────────────────────

  /**
   * The only endpoints that hand out capability directly. Both announce `roles`
   * to the target, which maps to the shared `["me"]` profile key — the person's
   * own screen updates without waiting for the poll, and since their sessions
   * were just revoked they will be re-authenticating shortly anyway.
   */
  static async changeSystemRole(req: Request, res: Response) {
    const schema = Joi.object({
      systemRole: Joi.string().required(),
      reason: ADMIN_REASON,
    });
    const { error, value } = schema.validate(req.body);
    if (error) return sendClientError(res, error, 400, { success: true });

    try {
      const result = await RoleAssignmentSvc.changeSystemRole(
        { userId: req.user!.userId, email: req.user!.email },
        req.params.id,
        value.systemRole,
        value.reason,
      );
      return res.status(200).json({ success: true, data: result.target });
    } catch (e: unknown) {
      if (e instanceof RoleAssignmentError) {
        return res
          .status(e.status)
          .json({ success: false, message: e.message, reason: e.reason });
      }
      const err = e as Error;
      return sendServerError(res, err, { success: true });
    }
  }

  static async changeRoleTypes(req: Request, res: Response) {
    const schema = Joi.object({
      roleType: Joi.array().items(Joi.string()).required(),
      reason: ADMIN_REASON,
    });
    const { error, value } = schema.validate(req.body);
    if (error) return sendClientError(res, error, 400, { success: true });

    try {
      const result = await RoleAssignmentSvc.changeRoleTypes(
        { userId: req.user!.userId, email: req.user!.email },
        req.params.id,
        value.roleType,
        value.reason,
      );
      return res.status(200).json({ success: true, data: result.target });
    } catch (e: unknown) {
      if (e instanceof RoleAssignmentError) {
        return res
          .status(e.status)
          .json({ success: false, message: e.message, reason: e.reason });
      }
      const err = e as Error;
      return sendServerError(res, err, { success: true });
    }
  }

  static async deleteUser(req: Request, res: Response) {
    try {
      const actor = {
        userId: req.user!.userId,
        email: req.user!.email,
      };
      const reason =
        typeof req.body?.reason === "string" ? req.body.reason : undefined;
      const result = await AdminSvc.deleteUser(actor, req.params.id, reason);
      return res.status(200).json({
        success: true,
        message: "User account deleted successfully",
        data: result,
      });
    } catch (e: unknown) {
      if (e instanceof AppError) {
        return res
          .status(e.status)
          .json({ success: false, message: e.message, code: e.code });
      }
      const err = e as Error;
      return sendServerError(res, err, { success: true });
    }
  }

  // ─── DISPUTES ────────────────────────────────────────────────────────────

  static async getDisputes(req: Request, res: Response) {
    try {
      const { page, limit } = paging(req);
      const queue = await AdminSvc.getDisputes(page, limit);
      const refunds = queue.rows;

      // The dates arrive as ISO strings already: the service caches this read,
      // and a cached value has been through JSON. Calling `toISOString()` on
      // them threw on every cache hit until the helper's return type started
      // saying so.
      const disputes = refunds.map((r) => ({
        id: r.id,
        bookingId: r.bookingId,
        bookingType: "event" as const,
        // `failureReason`/`adminNotes`/`resolvedAt`/`resolvedBy` no longer
        // exist on `Refund` — `reason` is the one surviving free-text field.
        reason: r.reason || "Refund failed",
        description: undefined,
        // A failed refund surfaces to admins as its own dispute state.
        status: r.status === "failed" ? ("refund_failed" as const) : r.status,
        createdAt: r.createdAt,
        resolvedAt: undefined,
        resolvedBy: undefined,
        adminNotes: undefined,
        citizen: {
          id: r.booking?.user?.id ?? "",
          name: r.booking?.user?.name ?? "Unknown",
          email: r.booking?.user?.email ?? "",
        },
        booking: {
          totalAmount: r.booking?.totalAmount,
          status: r.booking?.status,
          startAt: r.booking?.startAt ?? undefined,
          event: r.booking?.event ? { name: r.booking.event.name } : undefined,
        },
        refunds: r.payment
          ? [
              {
                id: r.id,
                bookingId: r.bookingId,
                amount: r.amount,
                status: r.status,
                method: "stripe",
                createdAt: r.createdAt,
              },
            ]
          : [],
      }));

      return res.status(200).json({
        success: true,
        data: disputes,
        pagination: {
          page: queue.page,
          limit: queue.limit,
          total: queue.total,
          totalPages: queue.totalPages,
        },
      });
    } catch (e: unknown) {
      const error = e as Error;
      return sendServerError(res, error, { success: true });
    }
  }

  static async getAllRefunds(req: Request, res: Response) {
    try {
      const { page, limit } = paging(req);
      const queue = await AdminSvc.getAllRefunds(page, limit);
      const refunds = queue.rows;

      const mapped = refunds.map((r) => ({
        id: r.id,
        bookingId: r.bookingId,
        amount: r.amount,
        status: r.status,
        method: r.payment?.method ?? "stripe",
        // `failureReason`/`adminNotes`/`resolvedAt` no longer exist on
        // `Refund` — `reason` is the one surviving free-text field.
        failureReason: r.reason || undefined,
        adminNotes: undefined,
        createdAt: r.createdAt,
        processedAt: undefined,
      }));

      return res.status(200).json({
        success: true,
        data: mapped,
        pagination: {
          page: queue.page,
          limit: queue.limit,
          total: queue.total,
          totalPages: queue.totalPages,
        },
      });
    } catch (e: unknown) {
      const error = e as Error;
      return sendServerError(res, error, { success: true });
    }
  }

  static async resolveDispute(req: Request, res: Response) {
    try {
      const schema = Joi.object({
        action: Joi.string().valid("approve", "reject").required(),
        reason: Joi.string().when("action", {
          is: "reject",
          then: Joi.string().trim().min(10).max(1000).required(),
          otherwise: Joi.string().optional(),
        }),
      });
      const { error, value } = schema.validate(req.body);
      if (error) return sendClientError(res, error, 400);

      const updated = await AdminSvc.resolveDispute(
        req.params.id,
        value.action,
        { userId: req.user!.userId, email: req.user!.email },
        value.reason,
      );
      return res.status(200).json({ success: true, data: updated });
    } catch (e: unknown) {
      const error = e as Error;
      return sendClientError(res, error, 400, { success: true });
    }
  }

  // ─── ASSET / SERVICE BOOKING DISPUTES ───────────────────────────────────

  static async getAssetBookingDisputes(req: Request, res: Response) {
    try {
      const { page, limit } = paging(req);
      const queue = await AdminSvc.getAssetBookingDisputes(page, limit);
      return res.status(200).json({
        success: true,
        data: queue.rows,
        pagination: {
          page: queue.page,
          limit: queue.limit,
          total: queue.total,
          totalPages: queue.totalPages,
        },
      });
    } catch (e: unknown) {
      const error = e as Error;
      return sendServerError(res, error, { success: true });
    }
  }

  static async resolveAssetBookingDispute(req: Request, res: Response) {
    try {
      const schema = Joi.object({
        resolution: Joi.string().valid("completed", "cancelled").required(),
      });
      const { error, value } = schema.validate(req.body);
      if (error) return sendClientError(res, error, 400, { success: true });

      const booking = await AdminSvc.resolveAssetBookingDispute(
        req.params.id,
        value.resolution,
      );
      return res.status(200).json({ success: true, data: booking });
    } catch (e: unknown) {
      const error = e as Error;
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2025"
      ) {
        return res.status(404).json({
          success: false,
          message: "No disputed booking with that id",
        });
      }
      return sendClientError(res, error, 400, { success: true });
    }
  }

  static async getServiceBookingDisputes(req: Request, res: Response) {
    try {
      const { page, limit } = paging(req);
      const queue = await AdminSvc.getServiceBookingDisputes(page, limit);
      return res.status(200).json({
        success: true,
        data: queue.rows,
        pagination: {
          page: queue.page,
          limit: queue.limit,
          total: queue.total,
          totalPages: queue.totalPages,
        },
      });
    } catch (e: unknown) {
      const error = e as Error;
      return sendServerError(res, error, { success: true });
    }
  }

  static async resolveServiceBookingDispute(req: Request, res: Response) {
    try {
      const schema = Joi.object({
        resolution: Joi.string().valid("completed", "cancelled").required(),
      });
      const { error, value } = schema.validate(req.body);
      if (error) return sendClientError(res, error, 400, { success: true });

      const booking = await AdminSvc.resolveServiceBookingDispute(
        req.params.id,
        value.resolution,
      );
      return res.status(200).json({ success: true, data: booking });
    } catch (e: unknown) {
      const error = e as Error;
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2025"
      ) {
        return res.status(404).json({
          success: false,
          message: "No disputed booking with that id",
        });
      }
      return sendClientError(res, error, 400, { success: true });
    }
  }

  // Retired (api#939): they recorded money as given back without sending it.
  static async manualRefund(req: Request, res: Response) {
    const { bookingId, amount } = req.body ?? {};
    return AdminCtrl.refuseManualRefund(
      req,
      res,
      "refund.manual",
      typeof bookingId === "string" ? bookingId.slice(0, 100) : "unknown",
      typeof amount === "number" ? { amount: String(amount) } : {},
    );
  }

  static async resolveManualRefund(req: Request, res: Response) {
    return AdminCtrl.refuseManualRefund(
      req,
      res,
      "refund.resolve_manual",
      req.params.id,
    );
  }

  private static async refuseManualRefund(
    req: Request,
    res: Response,
    action: "refund.manual" | "refund.resolve_manual",
    targetId: string,
    metadata: Record<string, unknown> = {},
  ) {
    try {
      return await AdminSvc.refuseManualRefund(
        action,
        targetId,
        { userId: req.user!.userId, email: req.user!.email },
        metadata,
      );
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  // Itemized refund for a single asset/service transaction, sent by Stripe.
  // Requires an Idempotency-Key so a double-click can't submit two refunds
  // for the same item.
  static async itemizedRefund(req: Request, res: Response) {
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
        amount: Joi.number().greater(0).required(),
        reason: Joi.string().required(),
      });
      const { error, value } = schema.validate(req.body);
      if (error) return sendClientError(res, error, 400);

      const refund = await AdminSvc.createItemizedRefund({
        transactionId: req.params.id,
        adminId: req.user!.userId,
        idempotencyKey,
        ...value,
      });
      return res.status(201).json({ success: true, data: refund });
    } catch (e: unknown) {
      const error = e as Error;
      return sendClientError(res, error, 400, { success: true });
    }
  }

  // An event or venue booking, sent by Stripe (api#939).
  static async refundBooking(req: Request, res: Response) {
    try {
      const idempotencyKey = req.header("Idempotency-Key");
      if (!idempotencyKey) {
        return res.status(400).json({
          success: false,
          message: "Idempotency-Key header is required",
        });
      }
      const schema = Joi.object({
        amount: Joi.number().greater(0).precision(2).strict().required(),
        reason: Joi.string().trim().max(500).required(),
        for: Joi.string().valid("line", "booking", "platform").required(),
        lineId: Joi.string().max(100).when("for", {
          is: "line",
          then: Joi.required(),
          otherwise: Joi.forbidden(),
        }),
      });
      const { error, value } = schema.validate(req.body);
      if (error) return sendClientError(res, error, 400);
      const data = await BookingRefundSvc.refund(
        {
          bookingId: req.params.id,
          amount: new Prisma.Decimal(value.amount),
          reason: value.reason,
          to:
            value.for === "line"
              ? { kind: "line", lineId: value.lineId }
              : { kind: value.for },
          idempotencyKey,
        },
        { userId: req.user!.userId, email: req.user!.email },
      );
      return res.status(201).json({ success: true, data });
    } catch (e: unknown) {
      if (e instanceof AppError) {
        return res
          .status(e.status)
          .json({ success: false, message: e.message, code: e.code });
      }
      return sendServerError(res, e, { success: true });
    }
  }

  static async getUnassignedRefunds(_req: Request, res: Response) {
    try {
      const data = await OutsideRefundSvc.listUnassigned();
      return res.status(200).json({ success: true, data });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  static async assignRefund(req: Request, res: Response) {
    try {
      const schema = Joi.object({
        for: Joi.string().valid("line", "booking", "platform").required(),
        lineId: Joi.string().max(100).when("for", {
          is: "line",
          then: Joi.required(),
          otherwise: Joi.forbidden(),
        }),
      });
      const { error, value } = schema.validate(req.body);
      if (error) return sendClientError(res, error, 400);
      const data = await OutsideRefundSvc.assign(
        req.params.id,
        value.for === "line"
          ? { kind: "line", lineId: value.lineId }
          : { kind: value.for },
        { userId: req.user!.userId, email: req.user!.email },
      );
      return res.status(200).json({ success: true, data });
    } catch (e: unknown) {
      if (e instanceof AppError) {
        return res
          .status(e.status)
          .json({ success: false, message: e.message, code: e.code });
      }
      return sendServerError(res, e, { success: true });
    }
  }

  // STATS
  static async getStats(req: Request, res: Response) {
    try {
      const data = await AdminSvc.getStats();
      return res.status(200).json({ success: true, data });
    } catch (e: unknown) {
      const error = e as Error;
      return sendServerError(res, error, { success: true });
    }
  }

  // ─── VENUES ───────────────────────────────────────────────────────────────

  static async getAllVenues(req: Request, res: Response) {
    try {
      const venues = await VenueSvc.findAllVenuesAdmin();
      return res.status(200).json({ success: true, data: venues });
    } catch (e: unknown) {
      const error = e as Error;
      return sendServerError(res, error, { success: true });
    }
  }

  static async getPendingVenues(req: Request, res: Response) {
    try {
      const venues = await VenueSvc.findAllVenuesAdmin({
        status: VenueStatus.pending,
      });
      return res.status(200).json({ success: true, data: venues });
    } catch (e: unknown) {
      const error = e as Error;
      return sendServerError(res, error, { success: true });
    }
  }

  static async approveVenue(req: Request, res: Response) {
    try {
      const venue = await AdminSvc.approveVenue(
        req.params.id,
        { userId: req.user!.userId, email: req.user!.email },
        req.user!.systemRole,
      );
      return res.status(200).json({ success: true, data: venue });
    } catch (e: unknown) {
      const error = e as Error;
      return sendClientError(res, error, 404, { success: true });
    }
  }

  static async rejectVenue(req: Request, res: Response) {
    try {
      const venue = await AdminSvc.rejectVenue(
        req.params.id,
        req.body?.reason,
        { userId: req.user!.userId, email: req.user!.email },
        req.user!.systemRole,
      );
      return res.status(200).json({ success: true, data: venue });
    } catch (e: unknown) {
      // A missing or invalid reason is a 400 (D6); the rest as before.
      return sendFailure(res, e, 404, { success: true });
    }
  }

  // ─── ASSETS ───────────────────────────────────────────────────────────────

  static async getPendingAssets(req: Request, res: Response) {
    try {
      const assets = await AssetSvc.findAllAssetsAdmin({
        status: AssetStatus.pending,
      });
      return res.status(200).json({ success: true, data: assets });
    } catch (e: unknown) {
      const error = e as Error;
      return sendServerError(res, error, { success: true });
    }
  }

  static async approveAsset(req: Request, res: Response) {
    try {
      const asset = await AdminSvc.approveAsset(
        req.params.id,
        { userId: req.user!.userId, email: req.user!.email },
        req.user!.systemRole,
      );
      return res.status(200).json({ success: true, data: asset });
    } catch (e: unknown) {
      const error = e as Error;
      return sendClientError(res, error, 404, { success: true });
    }
  }

  static async rejectAsset(req: Request, res: Response) {
    try {
      const asset = await AdminSvc.rejectAsset(
        req.params.id,
        req.body?.reason,
        { userId: req.user!.userId, email: req.user!.email },
        req.user!.systemRole,
      );
      return res.status(200).json({ success: true, data: asset });
    } catch (e: unknown) {
      // A missing or invalid reason is a 400 (D6); the rest as before.
      return sendFailure(res, e, 404, { success: true });
    }
  }

  static async getAllAssets(req: Request, res: Response) {
    try {
      const assets = await AssetSvc.findAllAssetsAdmin({});
      return res.status(200).json({ success: true, data: assets });
    } catch (e: unknown) {
      const error = e as Error;
      return sendServerError(res, error, { success: true });
    }
  }

  // ─── SERVICES ─────────────────────────────────────────────────────────────

  static async getPendingServices(req: Request, res: Response) {
    try {
      const services = await ServiceSvc.getAllServicesAdmin({
        status: ServiceStatus.pending,
      });
      return res.status(200).json({ success: true, data: services });
    } catch (e: unknown) {
      const error = e as Error;
      return sendServerError(res, error, { success: true });
    }
  }

  static async approveService(req: Request, res: Response) {
    try {
      const service = await AdminSvc.approveService(
        req.params.id,
        { userId: req.user!.userId, email: req.user!.email },
        req.user!.systemRole,
      );
      return res.status(200).json({ success: true, data: service });
    } catch (e: unknown) {
      const error = e as Error;
      return sendClientError(res, error, 404, { success: true });
    }
  }

  static async rejectService(req: Request, res: Response) {
    try {
      const service = await AdminSvc.rejectService(
        req.params.id,
        req.body?.reason,
        { userId: req.user!.userId, email: req.user!.email },
        req.user!.systemRole,
      );
      return res.status(200).json({ success: true, data: service });
    } catch (e: unknown) {
      // A missing or invalid reason is a 400 (D6); the rest as before.
      return sendFailure(res, e, 404, { success: true });
    }
  }

  static async getAllServices(req: Request, res: Response) {
    try {
      const services = await ServiceSvc.getAllServicesAdmin({});
      return res.status(200).json({ success: true, data: services });
    } catch (e: unknown) {
      const error = e as Error;
      return sendServerError(res, error, { success: true });
    }
  }

  // ─── EVENT TEMPLATES ──────────────────────────────────────────────────────

  static async getAllEventTemplates(req: Request, res: Response) {
    try {
      const { status } = req.query as { status?: string };
      const templateStatus = toEnum(EventTemplateStatus, status);
      const { page, limit } = paging(req);
      const queue = await AdminSvc.getEventTemplates(
        templateStatus,
        page,
        limit,
      );
      return res.status(200).json({
        success: true,
        data: queue.rows,
        pagination: {
          page: queue.page,
          limit: queue.limit,
          total: queue.total,
          totalPages: queue.totalPages,
        },
      });
    } catch (e: unknown) {
      const error = e as Error;
      return sendServerError(res, error, { success: true });
    }
  }

  static async getPendingEventTemplates(req: Request, res: Response) {
    try {
      const { page, limit } = paging(req);
      const queue = await AdminSvc.getEventTemplates(
        EventTemplateStatus.pending,
        page,
        limit,
      );
      return res.status(200).json({
        success: true,
        data: queue.rows,
        pagination: {
          page: queue.page,
          limit: queue.limit,
          total: queue.total,
          totalPages: queue.totalPages,
        },
      });
    } catch (e: unknown) {
      const error = e as Error;
      return sendServerError(res, error, { success: true });
    }
  }

  static async approveEventTemplate(req: Request, res: Response) {
    try {
      const template = await AdminSvc.approveEventTemplate(
        req.params.id,
        { userId: req.user!.userId, email: req.user!.email },
        req.user!.systemRole,
      );
      return res.status(200).json({ success: true, data: template });
    } catch (e: unknown) {
      const error = e as Error;
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2025"
      ) {
        return res
          .status(404)
          .json({ success: false, message: "Event template not found" });
      }
      return sendServerError(res, error, { success: true });
    }
  }

  static async rejectEventTemplate(req: Request, res: Response) {
    try {
      // The reason is checked by the service (D6): a 400 AppError, which
      // sendServerError below answers with its own status.
      const template = await AdminSvc.rejectEventTemplate(
        req.params.id,
        req.body?.reason,
        { userId: req.user!.userId, email: req.user!.email },
        req.user!.systemRole,
      );
      return res.status(200).json({ success: true, data: template });
    } catch (e: unknown) {
      const error = e as Error;
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2025"
      ) {
        return res
          .status(404)
          .json({ success: false, message: "Event template not found" });
      }
      return sendServerError(res, error, { success: true });
    }
  }

  // ─── EVENTS ───────────────────────────────────────────────────────────────

  static async getPendingEvents(req: Request, res: Response) {
    try {
      const events = await EventRequestSvc.findAllAdmin({
        requestStatus: "pending",
      });
      return res.status(200).json({ success: true, data: events });
    } catch (e: unknown) {
      const error = e as Error;
      return sendServerError(res, error, { success: true });
    }
  }

  static async getEventsNeedingReview(req: Request, res: Response) {
    try {
      const events = await EventRequestSvc.findNeedingReview();
      return res.status(200).json({ success: true, data: events });
    } catch (e: unknown) {
      const error = e as Error;
      return sendServerError(res, error, { success: true });
    }
  }

  /** Settle one booking of an Event flagged for review: attended or no-show. */
  static async settleBookingForReview(req: Request, res: Response) {
    try {
      const outcome = req.body?.outcome;
      if (outcome !== "attended" && outcome !== "noShow") {
        return res.status(400).json({
          success: false,
          message: 'outcome must be "attended" or "noShow"',
        });
      }
      const booking = await BookingSvc.settleForReview(
        req.params.id,
        outcome,
        req.user!.userId,
      );
      return res.status(200).json({ success: true, data: booking });
    } catch (e: unknown) {
      if (e instanceof AppError) {
        return res
          .status(e.status)
          .json({ success: false, message: e.message, code: e.code });
      }
      const error = e as Error;
      return sendServerError(res, error, { success: true });
    }
  }

  static async getAllEvents(req: Request, res: Response) {
    try {
      const { requestStatus } = req.query;
      const events = await EventRequestSvc.findAllAdmin({
        requestStatus: requestStatus as string | undefined,
      });
      return res.status(200).json({ success: true, data: events });
    } catch (e: unknown) {
      const error = e as Error;
      return sendServerError(res, error, { success: true });
    }
  }

  static async approveEvent(req: Request, res: Response) {
    try {
      const event = await AdminSvc.approveEvent(
        req.params.id,
        req.user!.userId,
        req.user!.systemRole,
        { userId: req.user!.userId, email: req.user!.email },
      );
      return res.status(200).json({ success: true, data: event });
    } catch (e: unknown) {
      const error = e as Error;
      return sendClientError(res, error, 404, { success: true });
    }
  }

  static async rejectEvent(req: Request, res: Response) {
    try {
      const event = await AdminSvc.rejectEvent(
        req.params.id,
        req.body?.reason,
        req.user!.userId,
        req.user!.systemRole,
        { userId: req.user!.userId, email: req.user!.email },
      );
      return res.status(200).json({ success: true, data: event });
    } catch (e: unknown) {
      // A missing or invalid reason is a 400 (D6); the rest as before.
      return sendFailure(res, e, 404, { success: true });
    }
  }

  // ─── REFUNDS ─────────────────────────────────────────────────────────────

  static async getFailedRefunds(req: Request, res: Response) {
    try {
      const refunds = await RefundSvc.getFailedRefunds();
      return res.status(200).json({ success: true, data: refunds });
    } catch (e: unknown) {
      const error = e as Error;
      return sendServerError(res, error, { success: true });
    }
  }

  static async getRefundFailureReason(req: Request, res: Response) {
    try {
      const result = await RefundSvc.getFailureReason(req.params.id);
      return res.status(200).json({ success: true, data: result });
    } catch (e: unknown) {
      const error = e as Error;
      return sendClientError(res, error, 400, { success: true });
    }
  }

  static async retryRefund(req: Request, res: Response) {
    try {
      const result = await AdminSvc.retryRefund(
        req.params.id,
        req.user!.userId,
      );
      return res.status(200).json({ success: true, data: result });
    } catch (e: unknown) {
      const error = e as Error;
      return sendClientError(res, error, 400, { success: true });
    }
  }
}
