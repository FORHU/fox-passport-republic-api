import type { Request, Response } from "express";
import Joi from "joi";
import { sendClientError, sendFailure } from "../../utils/errors";
import ConversationService from "../conversations/conversation.service";
import FoxerChatSvc, { FOXER_CHAT_NAME_MAX } from "./foxer-chat.service";

const createSchema = Joi.object({
  name: Joi.string().trim().min(1).max(FOXER_CHAT_NAME_MAX).required(),
  memberIds: Joi.array().items(Joi.string()).min(1).required(),
});

/** An Event's Foxers-only side chats, under /events/:eventId. */
export default class FoxerChatCtrl {
  // GET /events/:eventId/foxers — who can be in its side chats.
  static async foxers(req: Request, res: Response) {
    try {
      const data = await FoxerChatSvc.foxersOf(
        req.params.eventId,
        req.user!.userId,
      );
      res.json({ success: true, data });
    } catch (e) {
      sendFailure(res, e, 400, { success: true });
    }
  }

  // GET /events/:eventId/foxer-chats — the side chats this Foxer is in.
  static async list(req: Request, res: Response) {
    try {
      const data = await ConversationService.listFoxerChats(
        req.params.eventId,
        req.user!.userId,
      );
      res.json({ success: true, data });
    } catch (e) {
      sendFailure(res, e, 400, { success: true });
    }
  }

  // POST /events/:eventId/foxer-chats — start one.
  static async create(req: Request, res: Response) {
    const { error, value } = createSchema.validate(req.body);
    if (error) return sendClientError(res, error, 400);
    try {
      const data = await ConversationService.createFoxerChat({
        eventId: req.params.eventId,
        creatorId: req.user!.userId,
        name: value.name,
        memberIds: value.memberIds,
      });
      res.json({ success: true, data });
    } catch (e) {
      sendFailure(res, e, 400, { success: true });
    }
  }
}
