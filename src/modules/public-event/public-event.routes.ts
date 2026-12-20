import express from "express";
import PublicEventCtrl from "./public-event.controller";
import { privateNoStore } from "../../middleware/no-store.middleware";
import { authenticate } from "../../middleware/auth.middleware";

const router = express.Router();
router.use(privateNoStore);

// Free public events (api#566). Any signed-in citizen may browse and join;
// PublicEventSvc keeps the rules (own event, full, started, already a guest)
// and answers "not found" while PUBLIC_EVENTS is off. On
// validate-rbac-guards' allow-list.
router.get("/", authenticate, PublicEventCtrl.list);
router.get("/:id", authenticate, PublicEventCtrl.get);
router.post("/:id/join", authenticate, PublicEventCtrl.join);
router.delete("/:id/join", authenticate, PublicEventCtrl.leave);
// After the event turned private, someone who joined says whether they still
// go (api#577). Only for someone who was asked; PublicEventSvc checks it.
router.post("/:id/answer", authenticate, PublicEventCtrl.answer);

export default router;
