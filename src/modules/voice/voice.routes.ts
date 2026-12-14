import { Router, type Request, type Response } from "express";
import Joi from "joi";
import {
  authenticate,
  requirePermission,
} from "../../middleware/auth.middleware";
import { AppError, sendServerError } from "../../utils/errors";
import VoiceShopRepo from "./voice-shop.repository";
import VoiceShopService from "./voice-shop.service";
import VoiceService from "./voice.service";

const router = Router();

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

/** Required to buy anything, so a retry never buys twice. */
function requestKey(req: Request) {
  const key = req.header("Idempotency-Key")?.trim().slice(0, 100);
  if (!key) throw new AppError("Send an Idempotency-Key header.", 400);
  return key;
}

const price = Joi.number().positive().max(100_000).precision(2);

/** The signed-in person's messages and Tokens left, and history (api#658). */
router.get(
  "/balance",
  authenticate,
  handle(async (req) => {
    const userId = req.user!.userId;
    const [messages, tokens] = await Promise.all([
      VoiceService.balance(userId),
      VoiceShopRepo.tokens(userId),
    ]);
    return { ...messages, tokens };
  }),
);

/** What is on sale now (api#659). */
router.get(
  "/shop",
  authenticate,
  handle(() => VoiceShopService.catalogue()),
);

router.post(
  "/packages/:id/buy",
  authenticate,
  handle((req) => {
    const { method } = valid<{ method: "tokens" | "card" }>(
      Joi.object({ method: Joi.string().valid("tokens", "card").required() }),
      req.body,
    );
    const userId = req.user!.userId;
    return method === "tokens"
      ? VoiceShopService.buyWithTokens(userId, req.params.id, requestKey(req))
      : VoiceShopService.checkout(
          userId,
          "voice_package",
          req.params.id,
          requestKey(req),
        );
  }),
);

router.post(
  "/token-packs/:id/buy",
  authenticate,
  handle((req) =>
    VoiceShopService.checkout(
      req.user!.userId,
      "token_pack",
      req.params.id,
      requestKey(req),
    ),
  ),
);

/**
 * Card payment for the phone's payment sheet: answers with a client secret.
 * Off unless `VOICE_IN_APP_CARD_ENABLED=1` (Stripe test keys).
 */
router.post(
  "/packages/:id/pay",
  authenticate,
  handle((req) =>
    VoiceShopService.payInApp(
      req.user!.userId,
      "voice_package",
      req.params.id,
      requestKey(req),
    ),
  ),
);

router.post(
  "/token-packs/:id/pay",
  authenticate,
  handle((req) =>
    VoiceShopService.payInApp(
      req.user!.userId,
      "token_pack",
      req.params.id,
      requestKey(req),
    ),
  ),
);

router.get(
  "/purchases",
  authenticate,
  handle((req) => VoiceShopService.history(req.user!.userId)),
);

router.get(
  "/admin/catalogue",
  authenticate,
  requirePermission("rewards:manage"),
  handle(() => VoiceShopService.adminCatalogue()),
);

router.patch(
  "/admin/packages/:id",
  authenticate,
  requirePermission("rewards:manage"),
  handle((req) =>
    VoiceShopService.updatePackage(
      req.params.id,
      valid(
        Joi.object({
          pricePhp: price,
          priceTokens: Joi.number().integer().positive().max(1_000_000),
          active: Joi.boolean(),
        }).min(1),
        req.body,
      ),
      req.user,
    ),
  ),
);

router.patch(
  "/admin/token-packs/:id",
  authenticate,
  requirePermission("rewards:manage"),
  handle((req) =>
    VoiceShopService.updateTokenPack(
      req.params.id,
      valid(
        Joi.object({ pricePhp: price, active: Joi.boolean() }).min(1),
        req.body,
      ),
      req.user,
    ),
  ),
);

export default router;
