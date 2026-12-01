import { prisma } from "../../utils/prisma";
import { distinctCityCount } from "../../utils/stamp-cities";
import { REAL_STAMP } from "../../utils/seed-activity";
import FoxerScoreRepo from "../foxer-score/foxer-score.repository";

export interface CitizenCounters {
  attendedEvents: number;
  distinctVenues: number;
  distinctCities: number;
  reviews: number;
  posts: number;
  comments: number;
  likesReceived: number;
}

export interface FoxerCounters {
  listings: number;
  completedBookings: number;
  fiveStarReviews: number;
  quickReplies: number;
  reliableBookings: number;
}

export class AchievementRepo {
  static async getCitizenCounters(userId: string): Promise<CitizenCounters> {
    const [
      attendedEvents,
      venueStamps,
      cityStamps,
      reviews,
      posts,
      comments,
      likesReceived,
    ] = await Promise.all([
      // Attended events (passport stamps). Stamps from seeded activity are
      // shown but never count (api#524).
      prisma.passportStamp.count({
        where: { passport: { userId }, ...REAL_STAMP },
      }),
      // Distinct venues visited
      prisma.passportStamp.findMany({
        where: { passport: { userId }, venueId: { not: null }, ...REAL_STAMP },
        select: { venueId: true },
        distinct: ["venueId"],
      }),
      // Distinct cities visited, at Venues and Places (api#523)
      prisma.passportStamp.findMany({
        where: { passport: { userId }, ...REAL_STAMP },
        select: { locationCity: true },
      }),
      // Total reviews authored
      prisma.review.count({
        where: { userId },
      }),
      // Community feed posts
      prisma.post.count({
        where: { authorId: userId },
      }),
      // Post comments
      prisma.postComment.count({
        where: { authorId: userId },
      }),
      // Likes received on user's posts
      prisma.postLike.count({
        where: { post: { authorId: userId } },
      }),
    ]);

    const distinctCities = distinctCityCount(
      cityStamps.map((s) => s.locationCity),
    );

    return {
      attendedEvents,
      distinctVenues: venueStamps.length,
      distinctCities,
      reviews,
      posts,
      comments,
      likesReceived,
    };
  }

  static async getFoxerCounters(userId: string): Promise<FoxerCounters> {
    const [
      venues,
      assets,
      services,
      completedBookings,
      responsiveness,
      reliability,
    ] = await Promise.all([
      prisma.venue.findMany({
        where: { mayorId: userId },
        select: { id: true },
      }),
      prisma.asset.findMany({
        where: { ownerId: userId, deletedAt: null },
        select: { id: true },
      }),
      prisma.service.findMany({
        where: { ownerId: userId, deletedAt: null },
        select: { id: true },
      }),
      FoxerScoreRepo.getCompletedBookingsCount(userId),
      FoxerScoreRepo.getResponsivenessStats(userId),
      FoxerScoreRepo.getRecentBookingsReliability(userId),
    ]);

    const entityIds = [
      ...venues.map((v: { id: string }) => v.id),
      ...assets.map((a: { id: string }) => a.id),
      ...services.map((s: { id: string }) => s.id),
    ];

    const fiveStarReviews =
      entityIds.length > 0
        ? await prisma.review.count({
            where: {
              entityId: { in: entityIds },
              rating: 5,
            },
          })
        : 0;

    const listings = entityIds.length;
    const quickReplies = responsiveness.answeredWithin24h;
    const reliableBookings = Math.max(
      0,
      completedBookings - reliability.cancelledCount,
    );

    return {
      listings,
      completedBookings,
      fiveStarReviews,
      quickReplies,
      reliableBookings,
    };
  }
}

export default AchievementRepo;
