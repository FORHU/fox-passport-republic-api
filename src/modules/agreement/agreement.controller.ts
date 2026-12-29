import { Request, Response } from "express";
import Joi from "joi";
import {
  AgreementDisputeCategory,
  AgreementDisputeStatus,
  AgreementKind,
  AgreementStatus,
  RoleType,
} from "@prisma/client";
import {
  AppError,
  badRequest,
  sendAppError,
  sendServerError,
} from "../../utils/errors";
import { VALIDATE_ALL, sendValidationError } from "../../utils/validation";
import { AGREEMENT_ROLES, hashDocument } from "./agreement.content";
import AgreementSvc, {
  type DisputeInput,
  type PrepareInput,
  type RequestOrigin,
  type VersionContent,
} from "./agreement.service";
import { TERM_TYPES } from "./agreement.terms";
import { renderAgreementPdf } from "./agreement.pdf";

const actorOf = (req: Request) => ({
  userId: req.user!.userId,
  email: req.user!.email,
});

const originOf = (req: Request): RequestOrigin => ({
  ipAddress: req.ip,
  userAgent: req.get("user-agent")?.slice(0, 500),
});

const ID = Joi.object({ id: Joi.string().uuid().required() });
const role = Joi.string().valid(...AGREEMENT_ROLES);
const reason = Joi.string().trim().min(1).max(1000);
const PAGE = Joi.object({
  page: Joi.number().integer().min(1).default(1),
  limit: Joi.number().integer().min(1).max(100).default(20),
});

const title = Joi.string().trim().min(1).max(200);
const clauses = Joi.array()
  .items(
    Joi.object({
      key: Joi.string()
        .pattern(/^[a-z][a-z0-9_]{1,59}$/)
        .required(),
      heading: Joi.string().trim().min(1).max(200).required(),
      body: Joi.string().trim().min(1).max(20_000).required(),
    }),
  )
  .min(1)
  .max(60)
  .unique("key");
const termsDefinition = Joi.array()
  .items(
    Joi.object({
      key: Joi.string()
        .pattern(/^[a-z][a-zA-Z0-9]{1,59}$/)
        .required(),
      label: Joi.string().trim().min(1).max(120).required(),
      type: Joi.string()
        .valid(...TERM_TYPES)
        .required(),
      required: Joi.boolean().required(),
      after: Joi.string(),
    }),
  )
  .max(50)
  .unique("key");

// All of the content or none of it: none starts from the standard draft.
const VERSION_CREATE = Joi.object({
  role: role.required(),
  title,
  clauses,
  termsDefinition,
}).and("title", "clauses", "termsDefinition");
const VERSION_PATCH = Joi.object({ title, clauses, termsDefinition }).min(1);

const PREPARE = Joi.object({
  userId: Joi.string().uuid().required(),
  role: role.required(),
  kind: Joi.string()
    .valid(...Object.values(AgreementKind))
    .default(AgreementKind.original),
  previousAgreementId: Joi.string().uuid().when("kind", {
    is: AgreementKind.original,
    then: Joi.forbidden(),
    otherwise: Joi.required(),
  }),
  // Checked against the template version's own definition in the service.
  terms: Joi.object().unknown(true).required(),
  effectiveAt: Joi.date().iso().required(),
  expiresAt: Joi.date().iso().allow(null),
});

const LIST = PAGE.keys({
  userId: Joi.string().uuid(),
  role,
  status: Joi.string().valid(...Object.values(AgreementStatus)),
});
const REASON = Joi.object({ reason: reason.required() });
const ACCEPT = Joi.object({
  contentHash: Joi.string()
    .pattern(/^[0-9a-f]{64}$/)
    .required(),
});
const DECLINE = Joi.object({ reason });
const DISPUTE_OPEN = Joi.object({
  statement: Joi.string().trim().min(1).max(4000).required(),
  category: Joi.string()
    .valid(...Object.values(AgreementDisputeCategory))
    .required(),
  bookingId: Joi.string().trim().max(64),
});
const DISPUTE_EVIDENCE = Joi.object({
  note: Joi.string().trim().min(1).max(4000).required(),
});
const DISPUTE_ADJUSTMENT = DISPUTE_EVIDENCE.keys({
  refundId: Joi.string().trim().max(64),
  payoutId: Joi.string().trim().max(64),
}).xor("refundId", "payoutId");
const DISPUTE_DECISION = Joi.object({
  decision: Joi.string().trim().min(1).max(4000).required(),
});
const DISPUTE_LIST = PAGE.keys({
  status: Joi.string().valid(...Object.values(AgreementDisputeStatus)),
});

/** One place for validation errors, the response shape and server errors. */
function handle(
  run: (req: Request) => Promise<{ status?: number; data: unknown }>,
) {
  return async (req: Request, res: Response) => {
    try {
      const { status = 200, data } = await run(req);
      return res.status(status).json({ success: true, data });
    } catch (e: unknown) {
      if (e instanceof Joi.ValidationError) {
        return sendValidationError(res, e, { success: true });
      }
      return sendServerError(res, e, { success: true });
    }
  };
}

/**
 * Postgres can't store a NUL or half of a surrogate pair. Checked everywhere
 * in the input, because terms are free-form until the service reads them.
 */
function hasUnstorableText(value: unknown): boolean {
  if (typeof value === "string") {
    return value.includes("\0") || /\p{Cs}/u.test(value);
  }
  if (Array.isArray(value)) return value.some(hasUnstorableText);
  if (value && typeof value === "object") {
    return Object.entries(value).flat().some(hasUnstorableText);
  }
  return false;
}

const check = <T>(schema: Joi.ObjectSchema, input: unknown): T => {
  if (hasUnstorableText(input)) {
    throw badRequest("The text has a character that can't be stored.");
  }
  const { error, value } = schema.validate(input ?? {}, VALIDATE_ALL);
  if (error) throw error;
  return value as T;
};
const idOf = (req: Request, name = "id") =>
  check<{ id: string }>(ID, { id: req.params[name] }).id;
const reasonOf = (req: Request) =>
  check<{ reason: string }>(REASON, req.body).reason;

export default class AgreementCtrl {
  private static async sendAgreementPdf(
    res: Response,
    agreement: {
      id: string;
      status: string;
      contentHash: string | null;
      document: Parameters<typeof renderAgreementPdf>[0]["document"];
      signatures: Parameters<typeof renderAgreementPdf>[0]["signatures"];
    },
  ) {
    if (!agreement.contentHash) {
      throw badRequest(
        "An agreement must be sent before it can be downloaded.",
        "AGREEMENT_NOT_SENT",
      );
    }
    if (hashDocument(agreement.document) !== agreement.contentHash) {
      throw badRequest(
        "This agreement no longer matches its signed content.",
        "AGREEMENT_CHANGED",
      );
    }
    const pdf = await renderAgreementPdf({
      ...agreement,
      contentHash: agreement.contentHash,
    });
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="foxpassport-agreement-${agreement.id}.pdf"`,
    );
    res.setHeader("Cache-Control", "private, no-store");
    return res.status(200).send(pdf);
  }

  // Template versions
  static listVersions = handle(async (req) => ({
    data: await AgreementSvc.listVersions(
      check<{ role?: RoleType }>(Joi.object({ role }), req.query).role,
    ),
  }));
  static createVersion = handle(async (req) => {
    const { role, ...content } = check<{ role: RoleType } & VersionContent>(
      VERSION_CREATE,
      req.body,
    );
    return {
      status: 201,
      data: await AgreementSvc.createVersion(
        role,
        content.title ? content : undefined,
        actorOf(req),
      ),
    };
  });
  static updateVersion = handle(async (req) => ({
    data: await AgreementSvc.updateVersion(
      idOf(req),
      check(VERSION_PATCH, req.body),
      actorOf(req),
    ),
  }));
  static publishVersion = handle(async (req) => ({
    data: await AgreementSvc.publishVersion(idOf(req), actorOf(req)),
  }));

  // Agreements, for admins
  static list = handle(async (req) => {
    const { page, limit, ...filter } = check<{
      page: number;
      limit: number;
      userId?: string;
      role?: RoleType;
      status?: AgreementStatus;
    }>(LIST, req.query);
    return { data: await AgreementSvc.list(filter, page, limit) };
  });
  static get = handle(async (req) => ({
    data: await AgreementSvc.get(idOf(req)),
  }));
  static prepare = handle(async (req) => ({
    status: 201,
    data: await AgreementSvc.prepare(
      check<PrepareInput>(PREPARE, req.body),
      actorOf(req),
    ),
  }));
  static send = handle(async (req) => ({
    data: await AgreementSvc.send(idOf(req), actorOf(req)),
  }));
  static withdraw = handle(async (req) => ({
    data: await AgreementSvc.withdraw(idOf(req), reasonOf(req), actorOf(req)),
  }));
  static terminate = handle(async (req) => ({
    data: await AgreementSvc.terminate(idOf(req), reasonOf(req), actorOf(req)),
  }));
  static countersign = handle(async (req) => ({
    data: await AgreementSvc.countersign(
      idOf(req),
      actorOf(req),
      originOf(req),
    ),
  }));
  static listDisputes = handle(async (req) => {
    const { page, limit, status } = check<{
      page: number;
      limit: number;
      status?: AgreementDisputeStatus;
    }>(DISPUTE_LIST, req.query);
    return { data: await AgreementSvc.listDisputes(status, page, limit) };
  });
  static getDispute = handle(async (req) => ({
    data: await AgreementSvc.getDispute(idOf(req)),
  }));
  static openCompanyDispute = handle(async (req) => ({
    status: 201,
    data: await AgreementSvc.openCompanyDispute(
      idOf(req),
      check<DisputeInput>(DISPUTE_OPEN, req.body),
      actorOf(req),
    ),
  }));
  static addCompanyEvidence = handle(async (req) => ({
    status: 201,
    data: await AgreementSvc.addCompanyEvidence(
      idOf(req),
      check<{ note: string }>(DISPUTE_EVIDENCE, req.body).note,
      actorOf(req),
    ),
  }));
  static addAdjustment = handle(async (req) => ({
    status: 201,
    data: await AgreementSvc.addAdjustment(
      idOf(req),
      check<{ note: string; refundId?: string; payoutId?: string }>(
        DISPUTE_ADJUSTMENT,
        req.body,
      ),
      actorOf(req),
    ),
  }));
  static resolveDispute = handle(async (req) => ({
    data: await AgreementSvc.decideDispute(
      idOf(req),
      AgreementDisputeStatus.resolved,
      check<{ decision: string }>(DISPUTE_DECISION, req.body).decision,
      actorOf(req),
    ),
  }));
  static dismissDispute = handle(async (req) => ({
    data: await AgreementSvc.decideDispute(
      idOf(req),
      AgreementDisputeStatus.dismissed,
      check<{ decision: string }>(DISPUTE_DECISION, req.body).decision,
      actorOf(req),
    ),
  }));

  // The signed-in person's own
  static listMine = handle(async (req) => {
    const { page, limit } = check<{ page: number; limit: number }>(
      PAGE,
      req.query,
    );
    return {
      data: await AgreementSvc.listMine(req.user!.userId, page, limit),
    };
  });
  static getMine = handle(async (req) => ({
    data: await AgreementSvc.getMine(idOf(req), req.user!.userId),
  }));
  static accept = handle(async (req) => ({
    data: await AgreementSvc.accept(
      idOf(req),
      actorOf(req),
      check<{ contentHash: string }>(ACCEPT, req.body).contentHash,
      originOf(req),
    ),
  }));
  static decline = handle(async (req) => ({
    data: await AgreementSvc.decline(
      idOf(req),
      actorOf(req),
      check<{ reason?: string }>(DECLINE, req.body).reason,
    ),
  }));
  static openMyDispute = handle(async (req) => ({
    status: 201,
    data: await AgreementSvc.openMyDispute(
      idOf(req),
      check<DisputeInput>(DISPUTE_OPEN, req.body),
      actorOf(req),
    ),
  }));
  static addMyEvidence = handle(async (req) => ({
    status: 201,
    data: await AgreementSvc.addMyEvidence(
      idOf(req),
      idOf(req, "disputeId"),
      check<{ note: string }>(DISPUTE_EVIDENCE, req.body).note,
      actorOf(req),
    ),
  }));
  static listMyDisputes = handle(async (req) => ({
    data: await AgreementSvc.listMyDisputes(idOf(req), req.user!.userId),
  }));

  /** The signed-in Foxer can download only their own sent agreement. */
  static pdfMine = async (req: Request, res: Response) => {
    try {
      return await AgreementCtrl.sendAgreementPdf(
        res,
        await AgreementSvc.getMine(idOf(req), req.user!.userId),
      );
    } catch (error) {
      if (error instanceof AppError)
        return sendAppError(res, error, { success: true });
      console.error("Could not render Foxer agreement PDF", error);
      return res.status(500).json({
        success: false,
        message: "Could not generate the agreement PDF.",
        code: "INTERNAL",
      });
    }
  };

  /** An agreement administrator can download the same fixed record. */
  static pdf = async (req: Request, res: Response) => {
    try {
      return await AgreementCtrl.sendAgreementPdf(
        res,
        await AgreementSvc.get(idOf(req)),
      );
    } catch (error) {
      if (error instanceof AppError)
        return sendAppError(res, error, { success: true });
      console.error("Could not render admin agreement PDF", error);
      return res.status(500).json({
        success: false,
        message: "Could not generate the agreement PDF.",
        code: "INTERNAL",
      });
    }
  };
}
