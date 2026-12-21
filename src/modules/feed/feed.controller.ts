import { sendServerError, sendClientError } from "../../utils/errors";
import { AppError } from "../../utils/errors";
import { Request, Response } from "express";
import Joi from "joi";
import { parseWaveform } from "../../utils/waveform";
import { postJoi } from "../../utils/limits";
import { VALIDATE_ALL, sendValidationError } from "../../utils/validation";
import FeedService, { FEED_CATEGORIES, FeedMode } from "./feed.service";
import {
  PostType,
  FeedTab,
  PostVisibility,
  ReactionType,
} from "@prisma/client";

/**
 * `foryou` is the ranked mix and `recent` is strictly newest first. `top`
 * was the old ranked mode, so older web tabs still sending it get For you.
 * No mode, or one this server doesn't know, keeps the original pinned-first
 * order that older mobile builds expect.
 */
function parseFeedMode(mode: unknown): FeedMode {
  if (mode === "foryou" || mode === "top") return "foryou";
  if (mode === "recent") return "recent";
  return "legacy";
}

function statusForError(err: Error): number {
  // AppError carries its own status; message matching is the fallback for
  // anything still thrown as a plain Error.
  if (err instanceof AppError) return err.status;
  const message = err.message;
  if (
    message.includes("Unauthorized") ||
    message.includes("does not belong to you")
  )
    return 403;
  if (message.includes("not found")) return 404;
  return 400;
}

/**
 * `categories=photography,videography` (api#871): a comma list of at most 20
 * known categories. Empty for none; false when one is unknown.
 */
export function parseFeedCategories(value: unknown): string[] | false {
  if (value === undefined || value === "") return [];
  if (typeof value !== "string") return false;
  const list = [
    ...new Set(
      value
        .split(",")
        .map((c) => c.trim())
        .filter((c) => c.length > 0),
    ),
  ];
  if (list.length > 20) return false;
  return list.every((c) => FEED_CATEGORIES.includes(c)) ? list : false;
}

export default class FeedController {
  static async getFeed(req: Request, res: Response) {
    try {
      const { tab, type, authorId, search, limit, cursor, mode } = req.query;
      const parsedLimit = limit ? parseInt(limit as string, 10) : NaN;
      const categories = parseFeedCategories(req.query.categories);
      if (categories === false) {
        return res.status(400).json({
          success: false,
          message: "Unknown category in categories",
        });
      }

      const result = await FeedService.getFeed({
        tab: tab && tab !== "all" ? (tab as FeedTab) : undefined,
        type: type as PostType | undefined,
        authorId: authorId as string | undefined,
        search: search as string | undefined,
        limit: Number.isNaN(parsedLimit)
          ? undefined
          : Math.min(50, Math.max(1, parsedLimit)),
        cursor: cursor as string | undefined,
        viewerId: req.user?.userId,
        mode: parseFeedMode(mode),
        ...(categories.length > 0 && { categories }),
      });

      return res.status(200).json({
        success: true,
        data: result.posts,
        nextCursor: result.nextCursor,
        ...("anchor" in result ? { anchor: result.anchor } : {}),
      });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  /**
   * GET /feed/map?north&south&east&west | lat&lng, categories, limit: the
   * Home map's pins, inside a box or nearest a point (api#871).
   */
  static async getMap(req: Request, res: Response) {
    const categories = parseFeedCategories(req.query.categories);
    if (categories === false) {
      return res.status(400).json({
        success: false,
        message: "Unknown category in categories",
      });
    }
    const lat = Joi.number().min(-90).max(90);
    const lng = Joi.number().min(-180).max(180);
    const { error, value } = Joi.object({
      categories: Joi.any(),
      north: lat,
      south: lat,
      east: lng,
      west: lng,
      lat,
      lng,
      limit: Joi.number().integer().min(1).max(200),
    })
      .and("north", "south", "east", "west")
      .and("lat", "lng")
      .xor("north", "lat")
      .validate(req.query, VALIDATE_ALL);
    if (error) return sendValidationError(res, error, { success: true });
    if (
      value.north !== undefined &&
      (value.north <= value.south ||
        value.east <= value.west ||
        value.north - value.south > 10 ||
        value.east - value.west > 10)
    ) {
      return res.status(400).json({
        success: false,
        message:
          "The box must be north of south, east of west, and at most 10 degrees a side",
      });
    }

    try {
      const pins = await FeedService.getMapPins({
        ...(value.north !== undefined
          ? {
              box: {
                north: value.north,
                south: value.south,
                east: value.east,
                west: value.west,
              },
            }
          : { near: { lat: value.lat, lng: value.lng } }),
        categories,
        limit: value.limit,
      });
      return res.status(200).json({ success: true, data: pins });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  /**
   * GET /feed/providers?categories&limit&cursor: Foxers with a listing in
   * those categories and no reel yet (api#871).
   */
  static async getProviders(req: Request, res: Response) {
    const categories = parseFeedCategories(req.query.categories);
    if (categories === false) {
      return res.status(400).json({
        success: false,
        message: "Unknown category in categories",
      });
    }
    const { error, value } = Joi.object({
      categories: Joi.any(),
      limit: Joi.number().integer().min(1).max(50),
      cursor: Joi.string().uuid(),
    }).validate(req.query, VALIDATE_ALL);
    if (error) return sendValidationError(res, error, { success: true });

    try {
      const result = await FeedService.getProvidersWithoutReels({
        categories,
        limit: value.limit,
        cursor: value.cursor,
      });
      return res.status(200).json({
        success: true,
        data: result.items,
        nextCursor: result.nextCursor,
      });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  /** GET /feed/reels?country&city&province: reels, nearest first (api#646). */
  static async getReels(req: Request, res: Response) {
    const place = Joi.string().trim().max(100);
    const { error, value } = Joi.object({
      country: place.required(),
      city: place,
      province: place,
      limit: Joi.number().integer().min(1).max(50),
      cursor: Joi.string(),
    }).validate(req.query, VALIDATE_ALL);
    if (error) return sendValidationError(res, error, { success: true });

    try {
      const result = await FeedService.getReels({
        viewer: {
          country: value.country,
          city: value.city ?? null,
          province: value.province ?? null,
        },
        viewerId: req.user?.userId,
        limit: value.limit,
        cursor: value.cursor,
      });
      return res.status(200).json({
        success: true,
        data: result.posts,
        nextCursor: result.nextCursor,
      });
    } catch (e: unknown) {
      const err = e as Error;
      return res
        .status(statusForError(err))
        .json({ success: false, message: err.message });
    }
  }

  /** GET /feed/new-count?since=<ISO>&tab — feeds the "New posts" pill (app#308). */
  static async getNewPostsCount(req: Request, res: Response) {
    try {
      const { since, tab } = req.query;
      const sinceDate = typeof since === "string" ? new Date(since) : null;
      if (!sinceDate || Number.isNaN(sinceDate.getTime())) {
        return res.status(400).json({
          success: false,
          message: "`since` must be an ISO date",
        });
      }
      const count = await FeedService.countNewPosts(
        {
          tab: tab && tab !== "all" ? (tab as FeedTab) : undefined,
          viewerId: req.user?.userId,
        },
        sinceDate,
      );
      return res.status(200).json({ success: true, data: { count } });
    } catch (e: unknown) {
      return sendServerError(res, e);
    }
  }

  static async getPostById(req: Request, res: Response) {
    try {
      const { id } = req.params;
      const post = await FeedService.getPostById(id, req.user?.userId);
      return res.status(200).json({ success: true, data: post });
    } catch (e: unknown) {
      const error = e as Error;
      return res
        .status(statusForError(error))
        .json({ success: false, message: error.message });
    }
  }

  static async createPost(req: Request, res: Response) {
    const schema = Joi.object({
      type: Joi.string()
        .valid(...Object.values(PostType))
        .required(),
      content: postJoi().allow("").required(),
      mediaUrls: Joi.array().items(Joi.string().uri()).max(10).optional(),
      visibility: Joi.string()
        .valid(...Object.values(PostVisibility))
        .optional(),
      venueId: Joi.string().optional().allow(null),
      assetId: Joi.string().optional().allow(null),
      serviceId: Joi.string().optional().allow(null),
      eventId: Joi.string().optional().allow(null),
      reviewId: Joi.string().optional().allow(null),
      stampId: Joi.string().optional().allow(null),
      mediaTags: Joi.array()
        .items(
          Joi.object({
            mediaUrl: Joi.string().uri().required(),
            userId: Joi.string().required(),
            x: Joi.number().min(0).max(100).required(),
            y: Joi.number().min(0).max(100).required(),
          }),
        )
        .max(50)
        .optional(),
      pollOptions: Joi.array()
        .items(Joi.string().trim().min(1).max(120))
        .min(2)
        .max(10)
        .optional(),
      location: Joi.object({
        city: Joi.string().trim().max(100).required(),
        province: Joi.string().trim().max(100).allow(""),
        country: Joi.string().trim().max(100).required(),
      }).optional(),
    });

    const { error, value } = schema.validate(req.body, VALIDATE_ALL);
    if (error) return sendValidationError(res, error, { success: true });

    try {
      const post = await FeedService.createPost(req.user!, value);
      return res.status(201).json({ success: true, data: post });
    } catch (e: unknown) {
      const err = e as Error;
      return res
        .status(statusForError(err))
        .json({ success: false, message: err.message });
    }
  }

  static async deletePost(req: Request, res: Response) {
    try {
      const { id } = req.params;
      await FeedService.deletePost(id, req.user!);
      return res.status(200).json({ success: true, message: "Post deleted" });
    } catch (e: unknown) {
      const error = e as Error;
      return res
        .status(statusForError(error))
        .json({ success: false, message: error.message });
    }
  }

  static async editPost(req: Request, res: Response) {
    const schema = Joi.object({
      content: postJoi().min(1).optional(),
      mediaUrls: Joi.array().items(Joi.string().uri()).max(10).optional(),
      visibility: Joi.string()
        .valid(...Object.values(PostVisibility))
        .optional(),
    });
    const { error, value } = schema.validate(req.body, VALIDATE_ALL);
    if (error) return sendValidationError(res, error, { success: true });
    try {
      const { id } = req.params;
      const post = await FeedService.editPost(id, req.user!, value);
      return res.status(200).json({ success: true, data: post });
    } catch (e: unknown) {
      const err = e as Error;
      return res
        .status(statusForError(err))
        .json({ success: false, message: err.message });
    }
  }

  static async repost(req: Request, res: Response) {
    const schema = Joi.object({
      caption: postJoi().allow("").optional(),
    });
    const { error, value } = schema.validate(req.body, VALIDATE_ALL);
    if (error) return sendValidationError(res, error, { success: true });
    try {
      const { id } = req.params;
      const post = await FeedService.repost(id, req.user!, value.caption ?? "");
      return res.status(201).json({ success: true, data: post });
    } catch (e: unknown) {
      const err = e as Error;
      return res
        .status(statusForError(err))
        .json({ success: false, message: err.message });
    }
  }

  static async trackShare(req: Request, res: Response) {
    try {
      const { id } = req.params;
      const result = await FeedService.trackShare(id, req.user?.userId);
      return res.status(200).json({ success: true, data: result });
    } catch (e: unknown) {
      const err = e as Error;
      return res
        .status(statusForError(err))
        .json({ success: false, message: err.message });
    }
  }

  static async recordViews(req: Request, res: Response) {
    const schema = Joi.object({
      postIds: Joi.array()
        .items(Joi.string().uuid())
        .min(1)
        .max(FeedService.MAX_VIEW_BATCH)
        .required(),
    });
    const { error, value } = schema.validate(req.body, VALIDATE_ALL);
    if (error) return sendValidationError(res, error, { success: true });
    try {
      const recorded = await FeedService.recordViews(
        req.user!.userId,
        value.postIds,
      );
      return res.status(200).json({ success: true, data: { recorded } });
    } catch (e: unknown) {
      const err = e as Error;
      return res
        .status(statusForError(err))
        .json({ success: false, message: err.message });
    }
  }

  static async setReaction(req: Request, res: Response) {
    const schema = Joi.object({
      type: Joi.string()
        .valid(...Object.values(ReactionType))
        .allow(null)
        .required(),
    });
    const { error, value } = schema.validate(req.body);
    if (error) {
      return sendClientError(res, error, 400, { success: true });
    }
    try {
      const { id } = req.params;
      const result = await FeedService.setReaction(id, req.user!, value.type);
      return res.status(200).json({ success: true, data: result });
    } catch (e: unknown) {
      const err = e as Error;
      return res
        .status(statusForError(err))
        .json({ success: false, message: err.message });
    }
  }

  static async getReactionBreakdown(req: Request, res: Response) {
    try {
      const { id } = req.params;
      const breakdown = await FeedService.getReactionBreakdown(id);
      return res.status(200).json({ success: true, data: breakdown });
    } catch (e: unknown) {
      const error = e as Error;
      return res
        .status(statusForError(error))
        .json({ success: false, message: error.message });
    }
  }

  static async voteOnPoll(req: Request, res: Response) {
    const schema = Joi.object({
      optionId: Joi.string().required(),
    });
    const { error, value } = schema.validate(req.body);
    if (error) {
      return sendClientError(res, error, 400, { success: true });
    }

    try {
      const { id } = req.params;
      const poll = await FeedService.voteOnPoll(id, value.optionId, req.user!);
      return res.status(200).json({ success: true, data: poll });
    } catch (e: unknown) {
      const err = e as Error;
      return res
        .status(statusForError(err))
        .json({ success: false, message: err.message });
    }
  }

  static async toggleSave(req: Request, res: Response) {
    try {
      const { id } = req.params;
      const result = await FeedService.toggleSave(id, req.user!);
      return res.status(200).json({ success: true, data: result });
    } catch (e: unknown) {
      const error = e as Error;
      return res
        .status(statusForError(error))
        .json({ success: false, message: error.message });
    }
  }

  static async getSavedPosts(req: Request, res: Response) {
    try {
      const { limit, cursor } = req.query;
      const { posts, nextCursor } = await FeedService.getSavedPosts(
        req.user!,
        limit ? parseInt(limit as string, 10) : undefined,
        cursor as string | undefined,
      );
      return res.status(200).json({ success: true, data: posts, nextCursor });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  static async hidePost(req: Request, res: Response) {
    try {
      const { id } = req.params;
      await FeedService.hidePost(id, req.user!);
      return res.status(200).json({ success: true });
    } catch (e: unknown) {
      const error = e as Error;
      return res
        .status(statusForError(error))
        .json({ success: false, message: error.message });
    }
  }

  static async searchMentions(req: Request, res: Response) {
    try {
      const { q } = req.query;
      const users = await FeedService.searchMentionCandidates(
        (q as string) || "",
      );
      return res.status(200).json({ success: true, data: users });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  static async getComments(req: Request, res: Response) {
    try {
      const { id } = req.params;
      const { limit, cursor } = req.query;
      const comments = await FeedService.getComments(
        id,
        limit ? parseInt(limit as string, 10) : 50,
        cursor as string | undefined,
        req.user?.userId,
      );
      const counts = await FeedService.commentCounts(id);
      return res.status(200).json({ success: true, data: comments, counts });
    } catch (e: unknown) {
      const error = e as Error;
      return res
        .status(statusForError(error))
        .json({ success: false, message: error.message });
    }
  }

  static async addComment(req: Request, res: Response) {
    const schema = Joi.object({
      content: Joi.string().trim().min(1).max(1000).required(),
      parentId: Joi.string().optional(),
    });

    const { error, value } = schema.validate(req.body);
    if (error) {
      return sendClientError(res, error, 400, { success: true });
    }

    try {
      const { id } = req.params;
      const comment = await FeedService.addComment(
        id,
        req.user!,
        value.content,
        value.parentId,
      );
      return res.status(201).json({ success: true, data: comment });
    } catch (e: unknown) {
      const err = e as Error;
      return res
        .status(statusForError(err))
        .json({ success: false, message: err.message });
    }
  }

  static async addVoiceComment(req: Request, res: Response) {
    const schema = Joi.object({
      parentId: Joi.string().optional(),
      waveform: Joi.string().max(4000).optional(),
    }).unknown();

    const { error, value } = schema.validate(req.body);
    if (error) {
      return sendClientError(res, error, 400, { success: true });
    }
    if (!req.file) {
      return res
        .status(400)
        .json({ success: false, message: "Record something first." });
    }

    try {
      const comment = await FeedService.addVoiceComment(
        req.params.id,
        req.user!,
        req.file.buffer,
        parseWaveform(value.waveform),
        value.parentId,
      );
      return res.status(201).json({ success: true, data: comment });
    } catch (e: unknown) {
      const err = e as Error;
      return res
        .status(statusForError(err))
        .json({ success: false, message: err.message });
    }
  }

  static async editComment(req: Request, res: Response) {
    const schema = Joi.object({
      content: Joi.string().trim().min(1).max(1000).required(),
    });

    const { error, value } = schema.validate(req.body);
    if (error) {
      return sendClientError(res, error, 400, { success: true });
    }

    try {
      const { commentId } = req.params;
      const comment = await FeedService.editComment(
        commentId,
        req.user!,
        value.content,
      );
      return res.status(200).json({ success: true, data: comment });
    } catch (e: unknown) {
      const err = e as Error;
      return res
        .status(statusForError(err))
        .json({ success: false, message: err.message });
    }
  }

  static async deleteComment(req: Request, res: Response) {
    try {
      const { commentId } = req.params;
      await FeedService.deleteComment(commentId, req.user!);
      return res
        .status(200)
        .json({ success: true, message: "Comment deleted" });
    } catch (e: unknown) {
      const error = e as Error;
      return res
        .status(statusForError(error))
        .json({ success: false, message: error.message });
    }
  }

  static async setCommentReaction(req: Request, res: Response) {
    const schema = Joi.object({
      type: Joi.string()
        .valid(...Object.values(ReactionType))
        .allow(null)
        .required(),
    });
    const { error, value } = schema.validate(req.body);
    if (error) {
      return sendClientError(res, error, 400, { success: true });
    }
    try {
      const { id, commentId } = req.params;
      const result = await FeedService.setCommentReaction(
        id,
        commentId,
        req.user!,
        value.type,
      );
      return res.status(200).json({ success: true, data: result });
    } catch (e: unknown) {
      const err = e as Error;
      return res
        .status(statusForError(err))
        .json({ success: false, message: err.message });
    }
  }

  static async toggleCommentLike(req: Request, res: Response) {
    try {
      const { commentId } = req.params;
      const result = await FeedService.toggleCommentLike(commentId, req.user!);
      return res.status(200).json({ success: true, data: result });
    } catch (e: unknown) {
      const error = e as Error;
      return res
        .status(statusForError(error))
        .json({ success: false, message: error.message });
    }
  }

  static async addMediaTag(req: Request, res: Response) {
    const schema = Joi.object({
      mediaUrl: Joi.string().uri().required(),
      userId: Joi.string().required(),
      x: Joi.number().min(0).max(100).required(),
      y: Joi.number().min(0).max(100).required(),
    });
    const { error, value } = schema.validate(req.body);
    if (error) {
      return sendClientError(res, error, 400, { success: true });
    }
    try {
      const { id } = req.params;
      const tag = await FeedService.addMediaTag(id, req.user!, value);
      return res.status(201).json({ success: true, data: tag });
    } catch (e: unknown) {
      const err = e as Error;
      return res
        .status(statusForError(err))
        .json({ success: false, message: err.message });
    }
  }

  static async deleteMediaTag(req: Request, res: Response) {
    try {
      const { id, tagId } = req.params;
      const result = await FeedService.deleteMediaTag(id, tagId, req.user!);
      return res.status(200).json({ success: true, data: result });
    } catch (e: unknown) {
      const error = e as Error;
      return res
        .status(statusForError(error))
        .json({ success: false, message: error.message });
    }
  }
}
