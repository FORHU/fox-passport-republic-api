import { type RequestHandler, Router } from "express";
import multer from "multer";
import { VOICE_MAX_BYTES } from "../../utils/voice";
import ConversationController from "./conversation.controller";
import { authenticate } from "../../middleware/auth.middleware";
import {
  MULTER_FIELD_ARRAY_INDEX_LIMIT,
  safeMulter,
} from "../../middleware/safeMulter";

const router = Router();

const recording = safeMulter({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: VOICE_MAX_BYTES,
    files: 1,
    fieldArrayIndexLimit: MULTER_FIELD_ARRAY_INDEX_LIMIT,
  },
}).single("file");

/** Over the size limit answers 400 here, rather than as a server error. */
const voiceUpload: RequestHandler = (req, res, next) =>
  recording(req, res, (e: unknown) =>
    e
      ? res.status(400).json({
          success: false,
          message: "That recording is too large.",
          code: "VOICE_TOO_LARGE",
        })
      : next(),
  );

router.get("/", authenticate, ConversationController.getConversations);
router.get(
  "/can-message/:userId",
  authenticate,
  ConversationController.canMessage,
);
router.post("/", authenticate, ConversationController.startConversation);
router.post(
  "/inbox",
  authenticate,
  ConversationController.startInboxConversation,
);
router.get(
  "/inbox/suppliers",
  authenticate,
  ConversationController.listEventSuppliers,
);
router.post("/group", authenticate, ConversationController.createGroup);
router.patch("/:id/name", authenticate, ConversationController.renameGroup);
router.patch("/:id/photo", authenticate, ConversationController.setGroupPhoto);
router.patch("/:id/mute", authenticate, ConversationController.setMuted);
router.patch("/:id/pin", authenticate, ConversationController.setPinned);
router.post(
  "/:id/participants",
  authenticate,
  ConversationController.addParticipants,
);
router.delete(
  "/:id/participants/me",
  authenticate,
  ConversationController.leaveGroup,
);
router.delete(
  "/:id/participants/:userId",
  authenticate,
  ConversationController.removeMember,
);
router.post("/:id/accept", authenticate, ConversationController.acceptRequest);
router.post(
  "/:id/decline",
  authenticate,
  ConversationController.declineRequest,
);
router.get("/:id/messages", authenticate, ConversationController.getMessages);
router.get(
  "/:id/messages/search",
  authenticate,
  ConversationController.searchMessages,
);
router.post("/:id/messages", authenticate, ConversationController.sendMessage);
// A voice message into a voice-only chat (api#645), one "file" field.
router.post(
  "/:id/voice",
  authenticate,
  voiceUpload,
  ConversationController.sendVoice,
);
// Stop paying for a chat's voice messages, resume or take over (api#658).
router.post(
  "/:id/voice-payer",
  authenticate,
  ConversationController.setVoicePayer,
);
router.delete(
  "/:id/messages/:messageId",
  authenticate,
  ConversationController.deleteMessage,
);
router.post(
  "/:id/messages/:messageId/reaction",
  authenticate,
  ConversationController.reactToMessage,
);
router.patch(
  "/:id/messages/:messageId",
  authenticate,
  ConversationController.editMessage,
);
router.patch(
  "/:id/messages/:messageId/pin",
  authenticate,
  ConversationController.setPinnedMessage,
);
router.get(
  "/:id/pinned-message",
  authenticate,
  ConversationController.getPinnedMessage,
);
router.patch("/:id/read", authenticate, ConversationController.markRead);
router.get(
  "/:id/read-receipts",
  authenticate,
  ConversationController.getReadReceipts,
);
router.delete("/:id", authenticate, ConversationController.deleteChat);

export default router;
