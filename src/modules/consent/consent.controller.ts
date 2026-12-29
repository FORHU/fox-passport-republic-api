import { ConsentContext } from "@prisma/client";
import { Request, Response } from "express";
import Joi from "joi";
import { badRequest, sendServerError } from "../../utils/errors";
import { VALIDATE_ALL, sendValidationError } from "../../utils/validation";
import ConsentSvc, {
  type BookingKind,
  type ConsentDocumentType,
  type DocumentAcceptance,
} from "./consent.service";

const actorOf = (req: Request) => ({
  userId: req.user!.userId,
  email: req.user!.email,
});

const CONTEXT = Joi.string().valid(...Object.values(ConsentContext));
const TYPE = Joi.string().valid("terms", "privacy");
const SHA = Joi.string().pattern(/^[a-f0-9]{64}$/);
const ID = Joi.string().uuid();

const ACCEPTANCE = Joi.object({
  type: Joi.string()
    .valid("terms", "privacy", "cancellation_policy")
    .required(),
  version: Joi.string().trim().min(1).max(100).required(),
  sha256: SHA.required(),
  accepted: Joi.boolean().valid(true).required(),
  idempotencyKey: Joi.string()
    .pattern(/^[A-Za-z0-9._:-]{8,100}$/)
    .required(),
  booking: Joi.object({
    kind: Joi.string().valid("event", "asset", "service").required(),
    id: ID.required(),
  }).when("type", {
    is: "cancellation_policy",
    then: Joi.required(),
    otherwise: Joi.forbidden(),
  }),
});

const DOCUMENT_CREATE = Joi.object({
  type: TYPE.required(),
  version: Joi.string().trim().min(1).max(100).required(),
  canonicalMarkdown: Joi.string().min(1).max(200_000).required(),
  publicUrl: Joi.string().trim().min(1).max(2048).required(),
  contexts: Joi.array().items(CONTEXT).min(1).unique().required(),
});
const OPTIONAL_EVENT = Joi.object({
  purpose: Joi.string().valid("marketing").required(),
  action: Joi.string().valid("opted_in", "withdrawn").required(),
  context: CONTEXT.required(),
  idempotencyKey: Joi.string()
    .pattern(/^[A-Za-z0-9._:-]{8,100}$/)
    .required(),
});

const USER_ID = Joi.object({ userId: ID.required() });
const DOCUMENT_PARAMS = Joi.object({
  type: TYPE.required(),
  version: Joi.string().trim().min(1).max(100).required(),
});
const BOOKING_PARAMS = Joi.object({
  kind: Joi.string().valid("event", "asset", "service").required(),
  id: ID.required(),
});

function check<T>(schema: Joi.ObjectSchema, value: unknown): T {
  const { error, value: valid } = schema.validate(value ?? {}, VALIDATE_ALL);
  if (error) throw error;
  return valid as T;
}

async function handle(
  res: Response,
  run: () => Promise<{ status?: number; data: unknown }>,
) {
  try {
    const { status = 200, data } = await run();
    return res.status(status).json({ success: true, data });
  } catch (error) {
    if (error instanceof Joi.ValidationError) {
      return sendValidationError(res, error, { success: true });
    }
    return sendServerError(res, error, { success: true });
  }
}

function assertNoUnstorableText(value: unknown): void {
  if (typeof value === "string") {
    if (value.includes("\0") || /\p{Cs}/u.test(value)) {
      throw badRequest(
        "Document text contains characters that can't be stored.",
      );
    }
    return;
  }
  if (Array.isArray(value)) return value.forEach(assertNoUnstorableText);
  if (value && typeof value === "object") {
    return Object.values(value).forEach(assertNoUnstorableText);
  }
}

export default class ConsentCtrl {
  static current = (req: Request, res: Response) =>
    handle(res, async () => {
      const { context } = check<{ context: ConsentContext }>(
        Joi.object({ context: CONTEXT.required() }),
        req.query,
      );
      return {
        data: {
          documents: await ConsentSvc.listCurrent(context),
          context,
          enforcementEnabled: ConsentSvc.enforcementEnabled,
        },
      };
    });

  static document = (req: Request, res: Response) =>
    handle(res, async () => {
      const { type, version } = check<{
        type: ConsentDocumentType;
        version: string;
      }>(DOCUMENT_PARAMS, req.params);
      return { data: await ConsentSvc.getDocument(type, version) };
    });

  static cancellationPolicy = (req: Request, res: Response) =>
    handle(res, async () => {
      const booking = check<{ kind: BookingKind; id: string }>(
        BOOKING_PARAMS,
        req.params,
      );
      return {
        data: await ConsentSvc.getCancellationPolicy(req.user!.userId, booking),
      };
    });

  static createDraft = (req: Request, res: Response) =>
    handle(res, async () => {
      assertNoUnstorableText(req.body);
      const input = check<{
        type: ConsentDocumentType;
        version: string;
        canonicalMarkdown: string;
        publicUrl: string;
        contexts: ConsentContext[];
      }>(DOCUMENT_CREATE, req.body);
      return {
        status: 201,
        data: await ConsentSvc.createDraft(input, actorOf(req)),
      };
    });

  static accept = (req: Request, res: Response) =>
    handle(res, async () => {
      const input = check<{
        context: ConsentContext;
        acceptances: DocumentAcceptance[];
      }>(
        Joi.object({
          context: CONTEXT.required(),
          acceptances: Joi.array()
            .items(ACCEPTANCE)
            .min(1)
            .max(10)
            .unique("idempotencyKey")
            .required(),
        }),
        req.body,
      );
      return {
        status: 201,
        data: await ConsentSvc.accept(
          req.user!.userId,
          input.context,
          input.acceptances,
        ),
      };
    });

  static mine = (req: Request, res: Response) =>
    handle(res, async () => ({
      data: await ConsentSvc.listMine(req.user!.userId),
    }));

  static optional = (req: Request, res: Response) =>
    handle(res, async () => {
      const input = check<{
        purpose: "marketing";
        action: "opted_in" | "withdrawn";
        context: ConsentContext;
        idempotencyKey: string;
      }>(OPTIONAL_EVENT, req.body);
      return {
        status: 201,
        data: await ConsentSvc.recordOptional(req.user!.userId, input),
      };
    });

  static forUser = (req: Request, res: Response) =>
    handle(res, async () => {
      const { userId } = check<{ userId: string }>(USER_ID, req.params);
      return { data: await ConsentSvc.listUser(userId, actorOf(req)) };
    });
}
