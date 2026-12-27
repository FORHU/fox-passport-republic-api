import { randomUUID } from "node:crypto";
import { DeleteObjectCommand, S3Client } from "@aws-sdk/client-s3";
import {
  AssetStatus,
  Prisma,
  EventTemplateStatus,
  ServiceStatus,
  VenueStatus,
} from "@prisma/client";
import { prisma } from "../../utils/prisma";
import { AppError } from "../../utils/errors";
import VenueSvc from "../venue/venue.service";
import PlaceSvc from "../place/place.service";
import { s3ClientConfig } from "../../utils/s3";
import { AWS_S3_BUCKET } from "../../config";
import {
  leaderboardCache,
  passportCache,
  userCache,
} from "../../utils/cache-namespaces";
import ReferralRepo from "../referral/referral.repository";
import FacebookService from "../facebook/facebook.service";

/** What `anonymize` did, for the audit log and the caller. */
export interface AnonymizeResult {
  sessionsRevoked: number;
  documentsRemoved: number;
  documentsLeftInStorage: number;
  listingsArchived: number;
  /** Pending referrals that could no longer be earned (api#794). */
  referralsVoided: number;
  /** A Facebook connection was removed and its grant revoked (api#901). */
  facebookDisconnected: boolean;
}

/** The address a deleted account is left with: unique, and never deliverable. */
export const deletedEmail = (userId: string) =>
  `deleted-${userId}@deleted.foxpassport.invalid`;

/** The name a deleted account shows wherever its history appears (D3). */
export const DELETED_USER_NAME = "Deleted User";

const s3 = new S3Client(s3ClientConfig);

/**
 * Deletes an account the way the owner decided (api#684, decision 2b,
 * 2026-12-12): the person goes, the history others depend on stays.
 *
 * The `User` row is kept and scrubbed instead of removed. A hard delete
 * cascaded through 72 relations (other people's messages, investments,
 * reward history) and failed outright on any booking, payment or payout.
 * Kept as they are, under the anonymised name: bookings, invoices,
 * payments, refunds, payouts, reviews, conversations, ledger rows.
 *
 * Removed:
 * - every sign-in: sessions, credential and social accounts, pending
 *   verification codes. The password and Google id on the user go too, so
 *   the account cannot sign in again.
 * - personal data on the user and its profile: name, username, address,
 *   phone, photo, bio, links. The email becomes an undeliverable
 *   placeholder; the name becomes "Deleted User", and with no photo the
 *   apps show their default avatar.
 * - the codes others could reach the person by (D3, 2026-12-15): the
 *   personal QR code is replaced by an unknown one, so a printed or saved
 *   code no longer resolves, and the referral code is cleared, so nobody
 *   new can use it. Referrals already made keep their own copy of the code
 *   and their rewards.
 * - private documents (IDs, selfies, clearances, proof of funds): the
 *   stored objects, from both buckets (a document uploaded before the
 *   private bucket existed may sit in the public one), and the rows'
 *   storage keys. The rows stay, marked deleted, so a verification record
 *   still says that a document existed.
 * - follows, blocks, favourites, notifications, and email not yet sent.
 *
 * Their listings (venues, gear, services, packages, places) are archived,
 * so nobody books them again; past bookings of them keep their record.
 *
 * Idempotent: deleting a deleted account changes nothing more.
 */
export default class AccountDeletionSvc {
  /**
   * DEC-005 (owner decision, 2026-12-12): an account isn't deleted while it
   * still has business or financial obligations. Checked before anything is
   * revoked or anonymised; the refusal names what is still open so it can be
   * fulfilled, cancelled or refunded through the usual workflows first.
   */
  static async openObligations(userId: string, now = new Date()) {
    const LIVE = ["pending", "confirmed", "active"] as const;
    const live = { in: [...LIVE] };
    const [
      bookingsAsGuest,
      bookingsAsOrganizer,
      itemBookingsAsCustomer,
      itemBookingsAsProvider,
      disputedBookings,
      appointments,
      pendingRefunds,
      pendingPayouts,
      revenueShares,
    ] = await Promise.all([
      prisma.booking.count({
        where: { userId, status: { in: [...LIVE] }, endAt: { gt: now } },
      }),
      prisma.booking.count({
        where: {
          event: { organizerId: userId },
          status: { in: [...LIVE] },
          endAt: { gt: now },
        },
      }),
      Promise.all([
        prisma.assetBooking.count({ where: { userId, status: live } }),
        prisma.serviceBooking.count({ where: { userId, status: live } }),
      ]).then(([a, b]) => a + b),
      Promise.all([
        prisma.assetBooking.count({
          where: { asset: { ownerId: userId }, status: live },
        }),
        prisma.serviceBooking.count({
          where: { service: { ownerId: userId }, status: live },
        }),
      ]).then(([a, b]) => a + b),
      Promise.all([
        prisma.booking.count({
          where: {
            status: "disputed",
            OR: [{ userId }, { event: { organizerId: userId } }],
          },
        }),
        prisma.assetBooking.count({
          where: {
            status: "disputed",
            OR: [{ userId }, { asset: { ownerId: userId } }],
          },
        }),
        prisma.serviceBooking.count({
          where: {
            status: "disputed",
            OR: [{ userId }, { service: { ownerId: userId } }],
          },
        }),
      ]).then(([a, b, c]) => a + b + c),
      prisma.appointment.count({ where: { userId, status: "active" } }),
      // Owed to the person through any booking or payment of theirs (api#902):
      // gear and service refunds carry only their own booking, and checkout
      // refunds only the payment.
      prisma.refund.count({
        where: {
          status: "pending",
          OR: [
            { booking: { userId } },
            { assetBooking: { userId } },
            { serviceBooking: { userId } },
            { payment: { invoice: { payerId: userId } } },
          ],
        },
      }),
      prisma.payout.count({ where: { providerId: userId, status: "pending" } }),
      prisma.partnerInvestment.count({
        where: {
          status: "active",
          revenueSharePercent: { gt: 0 },
          ownerAcceptedAt: { not: null },
          OR: [{ shareEndsAt: null }, { shareEndsAt: { gt: now } }],
          AND: [
            {
              OR: [
                { partnerId: userId },
                { targetVenue: { mayorId: userId } },
                { targetEvent: { organizerId: userId } },
              ],
            },
          ],
        },
      }),
    ]);
    const open = {
      bookingsAsGuest,
      bookingsAsOrganizer,
      itemBookingsAsCustomer,
      itemBookingsAsProvider,
      disputedBookings,
      appointments,
      pendingRefunds,
      pendingPayouts,
      revenueShares,
    };
    return Object.fromEntries(
      Object.entries(open).filter(([, n]) => n > 0),
    ) as Partial<typeof open>;
  }

  /** Refuses (409) while `openObligations` finds anything (DEC-005). */
  static async assertDeletable(userId: string) {
    // Listings other people's records still point at (api#482).
    await VenueSvc.assertOwnerDeletable(userId);
    await PlaceSvc.assertCreatorDeletable(userId);
    const open = await this.openObligations(userId);
    const labels: Record<string, string> = {
      bookingsAsGuest: "upcoming bookings",
      bookingsAsOrganizer: "upcoming bookings on events they run",
      itemBookingsAsCustomer: "open gear or service bookings",
      itemBookingsAsProvider: "open bookings of their gear or services",
      disputedBookings: "disputed bookings",
      appointments: "active organizer or helper appointments",
      pendingRefunds: "pending refunds",
      pendingPayouts: "pending payouts",
      revenueShares: "active revenue-share agreements",
    };
    const parts = Object.entries(open).map(([k, n]) => `${n} ${labels[k]}`);
    if (parts.length > 0) {
      throw new AppError(
        `This account still has ${parts.join(", ")}. Fulfil, cancel or settle them first; then it can be deleted.`,
        409,
        "ACCOUNT_HAS_OBLIGATIONS",
      );
    }
  }

  static async anonymize(userId: string): Promise<AnonymizeResult> {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, email: true, deletedAt: true },
    });
    if (!user) throw new Error("User not found");
    await this.assertDeletable(userId);

    const now = new Date();
    const { sessionsRevoked, keys, listingsArchived, referralsVoided, fb } =
      await prisma.$transaction(async (tx) => {
        const files = await tx.file.findMany({
          where: { uploadedBy: userId, isPrivate: true, deletedAt: null },
          select: { id: true, storageKey: true },
        });
        await tx.file.updateMany({
          where: { id: { in: files.map((f) => f.id) } },
          data: { deletedAt: now, storageKey: null, url: "" },
        });

        const sessions = await tx.session.deleteMany({ where: { userId } });
        await tx.account.deleteMany({ where: { userId } });
        await tx.verification.deleteMany({
          where: { identifier: { contains: user.email } },
        });

        await tx.follow.deleteMany({
          where: { OR: [{ followerId: userId }, { followingId: userId }] },
        });
        await tx.block.deleteMany({
          where: { OR: [{ blockerId: userId }, { blockedId: userId }] },
        });
        await tx.favorite.deleteMany({ where: { userId } });
        // A third-party grant is a sign-in too (api#901): the row and its
        // tokens go with the account; Meta is asked to revoke after commit.
        const facebook = await tx.facebookConnection.findUnique({
          where: { userId },
          select: { userAccessTokenEnc: true },
        });
        await tx.facebookConnection.deleteMany({ where: { userId } });
        await tx.notification.deleteMany({ where: { userId } });
        // Mail not yet sent would go out to a deleted person; what was sent
        // stays as the record, without the address.
        await tx.emailOutbox.deleteMany({
          where: { to: user.email, status: "pending" },
        });
        await tx.emailOutbox.updateMany({
          where: { to: user.email },
          data: { to: deletedEmail(userId) },
        });

        const archived = await Promise.all([
          tx.venue.updateMany({
            where: { mayorId: userId, status: { not: VenueStatus.archived } },
            data: { status: VenueStatus.archived },
          }),
          tx.asset.updateMany({
            where: { ownerId: userId, status: { not: AssetStatus.archived } },
            data: { status: AssetStatus.archived },
          }),
          tx.service.updateMany({
            where: {
              ownerId: userId,
              status: { not: ServiceStatus.archived },
            },
            data: { status: ServiceStatus.archived },
          }),
          tx.eventTemplate.updateMany({
            where: {
              ownerId: userId,
              status: { not: EventTemplateStatus.archived },
            },
            data: { status: EventTemplateStatus.archived },
          }),
          tx.place.updateMany({
            where: { creatorId: userId, archivedAt: null },
            data: { archivedAt: now },
          }),
        ]);

        // Unearned referrals, either side (api#794); earned ones stand.
        const referralsVoided =
          await ReferralRepo.voidUnearnedForDeletedAccount(tx, userId);

        // The profile row carries its own photo, phone and address, which
        // public views fall back to when the user row has none.
        await tx.userProfile.updateMany({
          where: { userId },
          data: {
            phone: null,
            imgId: null,
            address: null,
            city: null,
            state: null,
            country: null,
            isPrivate: true,
          },
        });

        await tx.user.update({
          where: { id: userId },
          data: {
            email: deletedEmail(userId),
            name: DELETED_USER_NAME,
            firstName: null,
            middleName: null,
            lastName: null,
            // Same shape as the column's default: 32 hex characters.
            personalCode: randomUUID().replace(/-/g, ""),
            referralCode: null,
            username: null,
            password: null,
            passwordHash: null,
            googleId: null,
            isEmailVerified: false,
            address: null,
            city: null,
            state: null,
            district: null,
            country: null,
            phone: null,
            imgId: null,
            image: null,
            bio: null,
            socialLinks: Prisma.DbNull,
            isPrivate: true,
            roleType: [],
            deletedAt: user.deletedAt ?? now,
          },
        });

        return {
          sessionsRevoked: sessions.count,
          keys: files
            .map((f) => f.storageKey)
            .filter((k): k is string => Boolean(k)),
          listingsArchived: archived.reduce((n, r) => n + r.count, 0),
          referralsVoided,
          fb: facebook?.userAccessTokenEnc ?? null,
        };
      });

    // Caches first: the public profile and passport must stop answering now,
    // not after the storage removal below, which can be slow or fail.
    await userCache.invalidateAll();
    await passportCache.invalidateAll();
    await leaderboardCache.invalidateAll();
    // Storage is not part of the database transaction: an object that could
    // not be removed is logged for a person, never left silently.
    const left = await this.removeStoredDocuments(userId, keys);
    // Best effort and never thrown: the row is already gone either way.
    if (fb) await FacebookService.revokeGrant(userId, fb);

    return {
      sessionsRevoked,
      documentsRemoved: keys.length - left,
      documentsLeftInStorage: left,
      listingsArchived,
      referralsVoided,
      facebookDisconnected: Boolean(fb),
    };
  }

  /** Deletes each key from the media bucket, where documents are kept. */
  private static async removeStoredDocuments(
    userId: string,
    keys: string[],
  ): Promise<number> {
    const buckets = [AWS_S3_BUCKET].filter(Boolean) as string[];
    if (keys.length > 0 && buckets.length === 0) {
      console.error(
        "[ACCOUNT-DELETION-ATTENTION] no storage bucket configured: private documents not removed",
        { userId, keys: keys.length },
      );
      return keys.length;
    }
    let left = 0;
    for (const key of keys) {
      const results = await Promise.allSettled(
        buckets.map((Bucket) =>
          s3.send(new DeleteObjectCommand({ Bucket, Key: key })),
        ),
      );
      if (results.some((r) => r.status === "rejected")) {
        left += 1;
        console.error(
          "[ACCOUNT-DELETION-ATTENTION] private document not removed from storage",
          { userId, key },
        );
      }
    }
    return left;
  }
}
