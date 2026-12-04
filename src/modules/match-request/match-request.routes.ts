import { Router } from "express";
import { authenticate } from "../../middleware/auth.middleware";
import MatchRequestCtrl from "./match-request.controller";

/**
 * Match requests (api#525): the new flow, agreed before it's paid. Kept apart
 * from the legacy `/v1/matches` until the apps move here (phase 6). Every
 * route needs a signed-in account; MatchRequestSvc decides who may act:
 * the Citizen submits, cancels and pays; the Mayor and the Foxer answer.
 */
const router = Router();

router.post("/", authenticate, MatchRequestCtrl.submit);
router.get("/mine", authenticate, MatchRequestCtrl.listMine);
router.get("/inbox", authenticate, MatchRequestCtrl.listInbox);
router.get("/:id", authenticate, MatchRequestCtrl.get);
router.post("/:id/mayor-response", authenticate, MatchRequestCtrl.mayorRespond);
router.post("/:id/foxer-response", authenticate, MatchRequestCtrl.foxerRespond);
router.post("/:id/cancel", authenticate, MatchRequestCtrl.cancel);
router.post("/:id/pay", authenticate, MatchRequestCtrl.pay);
// Quotations (api#526): the Foxer sends; the Citizen accepts or declines.
router.post("/:id/quote", authenticate, MatchRequestCtrl.sendQuote);
router.post("/:id/quote/accept", authenticate, MatchRequestCtrl.acceptQuote);
router.post("/:id/quote/decline", authenticate, MatchRequestCtrl.declineQuote);

export default router;
