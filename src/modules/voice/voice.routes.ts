import { Router } from "express";
import { authenticate } from "../../middleware/auth.middleware";
import { sendServerError } from "../../utils/errors";
import VoiceService from "./voice.service";

const router = Router();

/** The signed-in person's voice messages left, and their history (api#658). */
router.get("/balance", authenticate, async (req, res) => {
  try {
    const data = await VoiceService.balance(req.user!.userId);
    res.json({ success: true, data });
  } catch (e) {
    sendServerError(res, e);
  }
});

export default router;
