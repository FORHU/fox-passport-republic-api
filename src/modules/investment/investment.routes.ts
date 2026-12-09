import express from "express";
import InvestmentCtrl from "./investment.controller";
import { authenticate } from "../../middleware/auth.middleware";

const router = express.Router();

// Specific routes before /:id
router.get("/map", InvestmentCtrl.getInvestmentsOnMap);
router.get(
  "/nearby-for-venue/:venueId",
  InvestmentCtrl.getNearbyInventoryForVenue,
);

// Owner consent (api#537): the target's owner sees and decides on investments.
router.get("/incoming", authenticate, InvestmentCtrl.listIncoming);

// General collection
router.get("/", InvestmentCtrl.getInvestments);
router.post("/", authenticate, InvestmentCtrl.createInvestment);

// Specific investment detail
router.get("/:id", InvestmentCtrl.getInvestmentById);
router.patch("/:id", authenticate, InvestmentCtrl.updateInvestment);
router.delete("/:id", authenticate, InvestmentCtrl.deleteInvestment);
router.patch("/:id/cancel", authenticate, InvestmentCtrl.cancelInvestment);
router.patch("/:id/archive", authenticate, InvestmentCtrl.archiveInvestment);
router.patch("/:id/accept", authenticate, InvestmentCtrl.acceptInvestment);
router.patch("/:id/decline", authenticate, InvestmentCtrl.declineInvestment);
// The owner ends an accepted revenue share with 30 days' notice (api#630).
router.patch("/:id/withdraw", authenticate, InvestmentCtrl.withdrawInvestment);

export default router;
