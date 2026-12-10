import express from "express";
import PersonalCodeCtrl from "./personal-code.controller";
import { authenticate, optionalAuth } from "../../middleware/auth.middleware";
import {
  personalCodeLookupRateLimit,
  personalCodeReplaceRateLimit,
} from "../../middleware/rate-limit.middleware";

const router = express.Router();

// A citizen's personal QR (api#605). `/me` routes come before `/:code`.
router.get("/me", authenticate, PersonalCodeCtrl.mine);
router.post(
  "/me/replace",
  authenticate,
  personalCodeReplaceRateLimit,
  PersonalCodeCtrl.replace,
);
// Public on purpose: the page behind `<site>/u/<code>` shows a name and photo.
router.get(
  "/:code",
  ...personalCodeLookupRateLimit,
  optionalAuth,
  PersonalCodeCtrl.publicProfile,
);

export default router;
