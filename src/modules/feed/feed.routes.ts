import { Router } from "express";
import FeedController from "./feed.controller";
import { voiceUpload } from "../../middleware/voiceUpload";
import { authenticate, optionalAuth } from "../../middleware/auth.middleware";
import { recordViewsLimiter, shareTrackLimiter } from "./feed.rateLimit";

const router = Router();

// Publicly readable feed with optional authentication (to detect isLikedByMe)
router.get("/", optionalAuth, FeedController.getFeed);
// Static sub-paths before the "/:id" catch-all so they aren't swallowed by it.
router.get("/reels", optionalAuth, FeedController.getReels);
router.get("/providers", FeedController.getProviders);
router.get("/map", FeedController.getMap);
router.get("/new-count", optionalAuth, FeedController.getNewPostsCount);
router.get("/saved", authenticate, FeedController.getSavedPosts);
router.get("/mentions/search", authenticate, FeedController.searchMentions);
router.get("/:id", optionalAuth, FeedController.getPostById);

// Post interactions requiring authentication
router.post("/", authenticate, FeedController.createPost);
// Static path, registered before the "/:id" POST routes below.
router.post(
  "/views",
  authenticate,
  recordViewsLimiter,
  FeedController.recordViews,
);
router.patch("/:id", authenticate, FeedController.editPost);
router.delete("/:id", authenticate, FeedController.deletePost);
router.post("/:id/repost", authenticate, FeedController.repost);
router.post(
  "/:id/share",
  optionalAuth,
  shareTrackLimiter,
  FeedController.trackShare,
);
router.post("/:id/reaction", authenticate, FeedController.setReaction);
router.get("/:id/reactions", FeedController.getReactionBreakdown);
router.post("/:id/save", authenticate, FeedController.toggleSave);
router.post("/:id/poll/vote", authenticate, FeedController.voteOnPoll);
router.post("/:id/hide", authenticate, FeedController.hidePost);
router.post("/:id/media-tags", authenticate, FeedController.addMediaTag);
router.delete(
  "/:id/media-tags/:tagId",
  authenticate,
  FeedController.deleteMediaTag,
);

// Comments
router.get("/:id/comments", optionalAuth, FeedController.getComments);
router.post("/:id/comments", authenticate, FeedController.addComment);
router.post(
  "/:id/comments/voice",
  authenticate,
  voiceUpload,
  FeedController.addVoiceComment,
);
router.patch(
  "/:id/comments/:commentId",
  authenticate,
  FeedController.editComment,
);
router.delete(
  "/:id/comments/:commentId",
  authenticate,
  FeedController.deleteComment,
);
// Heart toggle kept for clients that only know likes (mobile).
router.post(
  "/:id/comments/:commentId/like",
  authenticate,
  FeedController.toggleCommentLike,
);
router.post(
  "/:id/comments/:commentId/reaction",
  authenticate,
  FeedController.setCommentReaction,
);

export default router;
