import type { NextFunction, Request, Response } from "express";
import { sendFailure } from "../../utils/errors";
import BookingSvc from "./booking.service";

/**
 * Answers 404, exactly as for a missing booking, unless the signed-in person
 * may see the booking in the path. Parties then get each route's own answer
 * (api#899).
 */
export async function bookingVisible(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  try {
    await BookingSvc.assertCanSee(
      req.params.id ?? req.params.bookingId,
      req.user,
    );
    return next();
  } catch (e: unknown) {
    return sendFailure(res, e, 404, { success: true });
  }
}
