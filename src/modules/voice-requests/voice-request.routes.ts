import { Router, type Request, type Response } from "express";
import Joi from "joi";
import { authenticate } from "../../middleware/auth.middleware";
import { AppError, sendServerError } from "../../utils/errors";
import { voiceUpload } from "../../middleware/voiceUpload";
import { parseWaveform } from "../../utils/waveform";
import VoiceRequestService from "./voice-request.service";

/** Runs a handler and answers with its result, or the refusal it threw. */
const handle =
  (work: (req: Request) => Promise<unknown>) =>
  async (req: Request, res: Response) => {
    try {
      res.json({ success: true, data: await work(req) });
    } catch (e: unknown) {
      if (!(e instanceof AppError)) return sendServerError(res, e);
      res
        .status(e.status)
        .json({ success: false, message: e.message, code: e.code });
    }
  };

function valid<T>(schema: Joi.Schema<T>, value: unknown): T {
  const { error, value: checked } = schema.validate(value);
  if (error) throw new AppError(error.message, 400);
  return checked as T;
}

/** `/voice-requests` */
export const voiceRequestRoutes = Router();

voiceRequestRoutes.get(
  "/",
  authenticate,
  handle((req) => {
    const { box, within } = valid<{ box: "in" | "out"; within?: "24h" }>(
      Joi.object({
        box: Joi.string().valid("in", "out").default("in"),
        within: Joi.string().valid("24h"),
      }),
      req.query,
    );
    return VoiceRequestService.list(req.user!.userId, box, !!within);
  }),
);

voiceRequestRoutes.get(
  "/:id",
  authenticate,
  handle((req) => VoiceRequestService.get(req.user!.userId, req.params.id)),
);

voiceRequestRoutes.post(
  "/",
  authenticate,
  voiceUpload,
  handle((req) => {
    if (!req.file) throw new AppError("Record a hello first.", 400);
    const { toId, contextPostId, waveform } = valid<{
      toId: string;
      contextPostId?: string;
      waveform?: string;
    }>(
      Joi.object({
        toId: Joi.string().required(),
        contextPostId: Joi.string().max(100),
        waveform: Joi.string().max(4000),
      }).unknown(),
      req.body,
    );
    return VoiceRequestService.send(
      req.user!.userId,
      toId,
      req.file.buffer,
      parseWaveform(waveform),
      contextPostId,
    );
  }),
);

voiceRequestRoutes.post(
  "/:id/accept",
  authenticate,
  handle((req) => VoiceRequestService.accept(req.user!.userId, req.params.id)),
);

voiceRequestRoutes.post(
  "/:id/decline",
  authenticate,
  handle((req) => VoiceRequestService.decline(req.user!.userId, req.params.id)),
);

/** The two routes that live under `/users`. */
export const voiceUserRoutes = Router();

voiceUserRoutes.get(
  "/me/voice-request-settings",
  authenticate,
  handle((req) => VoiceRequestService.audience(req.user!.userId)),
);

voiceUserRoutes.put(
  "/me/voice-request-settings",
  authenticate,
  handle((req) => {
    const { acceptsFrom } = valid<{
      acceptsFrom: "everyone" | "following" | "nobody";
    }>(
      Joi.object({
        acceptsFrom: Joi.string()
          .valid("everyone", "following", "nobody")
          .required(),
      }),
      req.body,
    );
    return VoiceRequestService.setAudience(req.user!.userId, acceptsFrom);
  }),
);

voiceUserRoutes.get(
  "/:id/voice-card",
  authenticate,
  handle((req) => VoiceRequestService.card(req.user!.userId, req.params.id)),
);
