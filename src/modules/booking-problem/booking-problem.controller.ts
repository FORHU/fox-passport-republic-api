import type { Request, Response } from "express";
import { BookingProblemStatus } from "@prisma/client";
import Joi from "joi";
import {
  AppError,
  sendClientError,
  sendFailure,
  sendServerError,
} from "../../utils/errors";
import BookingProblemSvc from "./booking-problem.service";

const text = Joi.string().trim().min(1).max(2000).required();
const REPORT = Joi.object({ details: text });
const DECISION = Joi.object({
  outcome: Joi.string().valid("upheld", "dismissed").required(),
  decision: text,
});
const LIST = Joi.object({
  status: Joi.string().valid(...Object.values(BookingProblemStatus)),
  page: Joi.number().integer().min(1).default(1),
  limit: Joi.number().integer().min(1).max(100).default(20),
});

function handle<T>(
  schema: Joi.ObjectSchema<T> | null,
  from: "body" | "query",
  run: (value: T, req: Request) => Promise<unknown>,
  status = 200,
) {
  return async (req: Request, res: Response) => {
    try {
      const checked = schema?.validate(req[from]);
      if (checked?.error) return sendClientError(res, checked.error, 400);
      const data = await run(checked?.value as T, req);
      return res.status(status).json({ success: true, data });
    } catch (e: unknown) {
      if (e instanceof AppError) return sendFailure(res, e, e.status);
      return sendServerError(res, e, { success: true });
    }
  };
}

export default class BookingProblemCtrl {
  // POST /bookings/:id/problems
  static report = handle<{ details: string }>(
    REPORT,
    "body",
    ({ details }, req) =>
      BookingProblemSvc.report(req.params.id, req.user!.userId, details),
    201,
  );
  // GET /bookings/:id/problems
  static listMine = handle(null, "query", (_, req) =>
    BookingProblemSvc.listMine(req.params.id, req.user!.userId),
  );
  // GET /admin/booking-problems
  static list = handle<{
    status?: BookingProblemStatus;
    page: number;
    limit: number;
  }>(LIST, "query", ({ status, page, limit }) =>
    BookingProblemSvc.list(status, page, limit),
  );
  // PATCH /admin/booking-problems/:id
  static decide = handle<{
    outcome: "upheld" | "dismissed";
    decision: string;
  }>(DECISION, "body", ({ outcome, decision }, req) =>
    BookingProblemSvc.decide(req.params.id, outcome, decision, {
      userId: req.user!.userId,
      email: req.user!.email,
    }),
  );
}
