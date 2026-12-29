import express from "express";
import EventCtrl from "./event.controller";
import { authenticate } from "../../middleware/auth.middleware";
import appointmentTeamRoutes from "../appointment/appointment-team.routes";
import FoxerChatCtrl from "../foxer-chat/foxer-chat.controller";

const router = express.Router();

router.get("/", authenticate, EventCtrl.getEvents);
router.use("/:eventId/appointments", appointmentTeamRoutes);
// Foxers-only side chats: the service lets in the Event's Foxers only.
router.get("/:eventId/foxers", authenticate, FoxerChatCtrl.foxers);
router.get("/:eventId/foxer-chats", authenticate, FoxerChatCtrl.list);
router.post("/:eventId/foxer-chats", authenticate, FoxerChatCtrl.create);

export default router;
