import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import request from "supertest";
import type { ItemBookingStatus } from "@prisma/client";
import { prisma } from "../src/utils/prisma";
import { createTestToken } from "./setup";
import app from "../src/app";
import RewardService from "../src/modules/reward/reward.service";
import MilestoneSvc from "../src/modules/milestone/milestone.service";
import PassportSvc from "../src/modules/passport/passport.service";

/**
 * api#971: reviews of gear and services over HTTP (api#886). The rules are
 * tested on the service; these tests send the real requests, so a wrong
 * status, a missing guard or a changed response shape fails here. Real
 * database; rewards and notifications are replaced, since they run after the
 * response and are not what is under test.
 */

vi.mock("../src/modules/notifications/user-notification.service", () => ({
  default: { create: vi.fn().mockResolvedValue({}) },
}));

const runId = `revhttp-${Date.now()}`;
const hoursAgo = (n: number) => new Date(Date.now() - n * 3_600_000);
const inHours = (n: number) => new Date(Date.now() + n * 3_600_000);

describe.each(["asset", "service"] as const)(
  "reviews of a %s booking over HTTP",
  (kind) => {
    let citizen = "";
    let owner = "";
    let stranger = "";
    let admin = "";
    let listingId = "";
    const bookingIds: string[] = [];

    const user = async (tag: string) =>
      (
        await prisma.user.create({
          data: { email: `${tag}.${kind}.${runId}@example.com`, name: tag },
        })
      ).id;

    const auth = (userId: string, role: "user" | "admin" = "user") =>
      `Bearer ${createTestToken(userId, `${userId}@example.com`, [], role)}`;

    /** A booking of the citizen's: over and paid, unless a test says not. */
    const book = async ({
      status = "completed" as ItemBookingStatus,
      over = true,
      userId = citizen,
    } = {}) => {
      const shared = {
        userId,
        totalAmount: 100,
        platformFeeAmount: 0,
        status,
      };
      const row =
        kind === "asset"
          ? await prisma.assetBooking.create({
              data: {
                ...shared,
                assetId: listingId,
                startDate: over ? hoursAgo(72) : inHours(24),
                endDate: over ? hoursAgo(48) : inHours(48),
                quantity: 1,
                fulfillmentType: "pickup",
              },
            })
          : await prisma.serviceBooking.create({
              data: {
                ...shared,
                serviceId: listingId,
                scheduledDate: over ? hoursAgo(72) : inHours(24),
                endDate: over ? hoursAgo(48) : inHours(48),
                location: "Somewhere",
              },
            });
      bookingIds.push(row.id);
      return row.id;
    };

    const bookingField =
      kind === "asset" ? "assetBookingId" : "serviceBookingId";
    const create = (body: Record<string, unknown>, as = citizen) =>
      request(app)
        .post("/api/v1/reviews/create")
        .set("Authorization", auth(as))
        .send(body);
    /** A review of a fresh booking, as the citizen. */
    const review = async (extra: Record<string, unknown> = {}) => {
      const res = await create({
        [bookingField]: await book(),
        rating: 4,
        comment: "Arrived on time and worked well",
        ...extra,
      });
      expect(res.status).toBe(201);
      return res.body.data.id as string;
    };

    beforeAll(async () => {
      vi.spyOn(RewardService, "grant").mockResolvedValue(undefined as never);
      vi.spyOn(MilestoneSvc, "reconcile").mockResolvedValue(undefined as never);
      vi.spyOn(PassportSvc, "awardBadgeByName").mockResolvedValue(
        undefined as never,
      );
      [citizen, owner, stranger, admin] = await Promise.all(
        ["citizen", "owner", "stranger", "admin"].map(user),
      );
      const listing = {
        ownerId: owner,
        name: `Listing ${runId}`,
        description: "d",
        price: 100,
        billingRate: "daily" as const,
      };
      listingId =
        kind === "asset"
          ? (
              await prisma.asset.create({
                data: { ...listing, category: "audio" },
              })
            ).id
          : (
              await prisma.service.create({
                data: { ...listing, category: "dj", status: "available" },
              })
            ).id;
    });

    afterAll(async () => {
      vi.restoreAllMocks();
      // Reviews, replies and votes go with their booking or their user.
      if (kind === "asset") {
        await prisma.assetBooking.deleteMany({
          where: { id: { in: bookingIds } },
        });
        await prisma.asset.deleteMany({ where: { id: listingId } });
      } else {
        await prisma.serviceBooking.deleteMany({
          where: { id: { in: bookingIds } },
        });
        await prisma.service.deleteMany({ where: { id: listingId } });
      }
      await prisma.user.deleteMany({
        where: { id: { in: [citizen, owner, stranger, admin] } },
      });
    });

    describe("writing a review", () => {
      it("answers 201 with the review of the listing, and stores it", async () => {
        const id = await book();
        const res = await create({
          [bookingField]: id,
          rating: 5,
          comment: "Great",
          quality: 5,
        });
        expect(res.status).toBe(201);
        expect(res.body.success).toBe(true);
        expect(res.body.data).toMatchObject({
          rating: 5,
          comment: "Great",
          quality: 5,
          userId: citizen,
          entityId: listingId,
          entityType: kind,
          [bookingField]: id,
        });
        const stored = await prisma.review.findFirst({
          where: { [bookingField]: id },
        });
        expect(stored?.id).toBe(res.body.data.id);
      });

      it("takes a review of the Provider of the booking", async () => {
        const res = await create({
          [bookingField]: await book(),
          rating: 3,
          entityType: "foxer",
          entityId: owner,
        });
        expect(res.status).toBe(201);
        expect(res.body.data).toMatchObject({
          entityType: "foxer",
          entityId: owner,
        });
      });

      it("needs a sign-in", async () => {
        const res = await request(app)
          .post("/api/v1/reviews/create")
          .send({ [bookingField]: await book(), rating: 5 });
        expect(res.status).toBe(401);
      });

      it.each([
        ["no booking named", () => ({}), /must name the booking/],
        ["a rating of 0", () => ({ rating: 0 }), /whole number from 1 to 5/],
        ["a rating of 6", () => ({ rating: 6 }), /whole number from 1 to 5/],
        ["a half rating", () => ({ rating: 3.5 }), /whole number from 1 to 5/],
        ["a sub-rating out of range", () => ({ quality: 9 }), /quality/],
      ])("answers 400 for %s", async (_name, extra, message) => {
        const body: Record<string, unknown> = {
          rating: 4,
          [bookingField]: await book(),
          ...extra(),
        };
        if (_name === "no booking named") delete body[bookingField];
        const res = await create(body);
        expect(res.status).toBe(400);
        expect(res.body.message).toMatch(message);
      });

      it("answers 400 when two bookings are named", async () => {
        const res = await create({
          [bookingField]: await book(),
          bookingId: "someone-elses",
          rating: 4,
        });
        expect(res.status).toBe(400);
        expect(res.body.message).toMatch(/one booking only/);
      });

      it("answers 400 the second time for the same booking", async () => {
        const id = await book();
        expect((await create({ [bookingField]: id, rating: 4 })).status).toBe(
          201,
        );
        const again = await create({ [bookingField]: id, rating: 2 });
        expect(again.status).toBe(400);
        expect(again.body.message).toMatch(/already exists/);
      });

      it("answers 400 for a booking that is pending, cancelled or disputed", async () => {
        for (const status of ["pending", "cancelled", "disputed"] as const) {
          const res = await create({
            [bookingField]: await book({ status }),
            rating: 4,
          });
          expect(res.status, status).toBe(400);
          expect(res.body.message).toMatch(/pending, cancelled or disputed/);
        }
      });

      it("answers 400 for a booking that is not over yet", async () => {
        const res = await create({
          [bookingField]: await book({ status: "confirmed", over: false }),
          rating: 4,
        });
        expect(res.status).toBe(400);
        expect(res.body.message).toMatch(/completed or attended/);
      });

      it("answers a stranger's booking like a missing one", async () => {
        const mine = await book();
        const missing = await create(
          { [bookingField]: "does-not-exist", rating: 4 },
          stranger,
        );
        const theirs = await create(
          { [bookingField]: mine, rating: 4 },
          stranger,
        );
        expect(theirs.status).toBe(missing.status);
        expect(theirs.body.message).toBe(missing.body.message);
        expect(
          await prisma.review.count({ where: { [bookingField]: mine } }),
        ).toBe(0);
      });

      it("answers 400 for something the booking was not for", async () => {
        const res = await create({
          [bookingField]: await book(),
          rating: 4,
          entityType: kind,
          entityId: "another-listing",
        });
        expect(res.status).toBe(400);
        expect(res.body.message).toMatch(/listing or the Provider/);
      });
    });

    describe("reading reviews", () => {
      it("reads one review without signing in", async () => {
        const id = await review();
        const res = await request(app).get(`/api/v1/reviews/${id}`);
        expect(res.status).toBe(200);
        expect(res.body.data).toMatchObject({ id, entityId: listingId });
      });

      it("answers 404 for a review that does not exist", async () => {
        const res = await request(app).get("/api/v1/reviews/does-not-exist");
        expect(res.status).toBe(404);
      });

      it("lists the reviews of a listing, and of the person who wrote them", async () => {
        const id = await review();
        const byTarget = await request(app)
          .get("/api/v1/reviews")
          .query({ targetId: listingId, targetType: kind });
        expect(byTarget.status).toBe(200);
        expect(byTarget.body.data.map((r: { id: string }) => r.id)).toContain(
          id,
        );
        const byListing = await request(app).get(
          `/api/v1/reviews/listing/${listingId}`,
        );
        expect(byListing.status).toBe(200);
        const mine = await request(app)
          .get(`/api/v1/reviews/user/${citizen}`)
          .set("Authorization", auth(stranger));
        expect(mine.status).toBe(200);
        expect(mine.body.data.map((r: { id: string }) => r.id)).toContain(id);
      });

      it("keeps a person's reviews behind a sign-in", async () => {
        const res = await request(app).get(`/api/v1/reviews/user/${citizen}`);
        expect(res.status).toBe(401);
      });
    });

    describe("replying", () => {
      it("lets the author reply, and answers 201", async () => {
        const id = await review();
        const res = await request(app)
          .post(`/api/v1/reviews/${id}/reply`)
          .set("Authorization", auth(citizen))
          .send({ text: "Thanks again" });
        expect(res.status).toBe(201);
        expect(res.body.data).toMatchObject({
          reviewId: id,
          userId: citizen,
          text: "Thanks again",
        });
      });

      it("refuses someone with no part in it, and stores nothing", async () => {
        const id = await review();
        const res = await request(app)
          .post(`/api/v1/reviews/${id}/reply`)
          .set("Authorization", auth(stranger))
          .send({ text: "Not mine" });
        expect(res.status).toBe(400);
        expect(res.body.message).toMatch(/author or the venue host/);
        expect(
          await prisma.reviewReply.count({ where: { reviewId: id } }),
        ).toBe(0);
      });

      it("answers 400 for a review that does not exist", async () => {
        const res = await request(app)
          .post("/api/v1/reviews/does-not-exist/reply")
          .set("Authorization", auth(citizen))
          .send({ text: "Hello" });
        expect(res.status).toBe(400);
        expect(res.body.message).toBe("Review not found");
      });

      it("needs a sign-in", async () => {
        const res = await request(app)
          .post(`/api/v1/reviews/${await review()}/reply`)
          .send({ text: "Hello" });
        expect(res.status).toBe(401);
      });
    });

    describe("the helpful vote", () => {
      it("counts a vote and takes it back on the second tap", async () => {
        const id = await review();
        const vote = () =>
          request(app)
            .post(`/api/v1/reviews/${id}/helpful`)
            .set("Authorization", auth(stranger));
        const first = await vote();
        expect(first.status).toBe(200);
        expect(first.body.data).toEqual({ helpful: true, helpfulCount: 1 });
        const second = await vote();
        expect(second.status).toBe(200);
        expect(second.body.data).toEqual({ helpful: false, helpfulCount: 0 });
      });

      it("refuses the author's own review", async () => {
        const id = await review();
        const res = await request(app)
          .post(`/api/v1/reviews/${id}/helpful`)
          .set("Authorization", auth(citizen));
        expect(res.status).toBe(400);
        expect(res.body.message).toMatch(/your own review/);
      });

      it("answers 404 for a review that does not exist, and 401 with no sign-in", async () => {
        const missing = await request(app)
          .post("/api/v1/reviews/does-not-exist/helpful")
          .set("Authorization", auth(stranger));
        expect(missing.status).toBe(404);
        const anon = await request(app).post(
          `/api/v1/reviews/${await review()}/helpful`,
        );
        expect(anon.status).toBe(401);
      });
    });

    describe("editing", () => {
      const edit = (id: string, body: unknown, as = citizen) =>
        request(app)
          .put(`/api/v1/reviews/${id}`)
          .set("Authorization", auth(as))
          .send(body as object);

      it("lets the author change the rating and the comment", async () => {
        const id = await review();
        const res = await edit(id, { rating: 2, comment: "Changed my mind" });
        expect(res.status).toBe(200);
        expect(res.body.data).toMatchObject({
          id,
          rating: 2,
          comment: "Changed my mind",
        });
        const stored = await prisma.review.findUniqueOrThrow({ where: { id } });
        expect(stored).toMatchObject({ rating: 2, comment: "Changed my mind" });
      });

      it("refuses anyone else with 403, and changes nothing", async () => {
        const id = await review();
        const res = await edit(id, { rating: 1 }, stranger);
        expect(res.status).toBe(403);
        expect(
          (await prisma.review.findUniqueOrThrow({ where: { id } })).rating,
        ).toBe(4);
      });

      it("lets an admin edit", async () => {
        const id = await review();
        const res = await request(app)
          .put(`/api/v1/reviews/${id}`)
          .set("Authorization", auth(admin, "admin"))
          .send({ comment: "Edited by an admin" });
        expect(res.status).toBe(200);
        expect(res.body.data.comment).toBe("Edited by an admin");
      });

      it("answers 404 for a review that does not exist", async () => {
        expect((await edit("does-not-exist", { rating: 3 })).status).toBe(404);
      });

      it.each([
        ["an empty body", {}],
        ["a rating of 9", { rating: 9 }],
        ["a half rating", { rating: 2.5 }],
        ["a field that is not editable", { entityId: "x", rating: 3 }],
        ["a user id", { userId: "someone-else" }],
      ])("answers 400 for %s", async (_name, body) => {
        const id = await review();
        const res = await edit(id, body);
        expect(res.status).toBe(400);
        const stored = await prisma.review.findUniqueOrThrow({ where: { id } });
        expect(stored.userId).toBe(citizen);
        expect(stored.entityId).toBe(listingId);
      });

      it("needs a sign-in", async () => {
        const res = await request(app)
          .put(`/api/v1/reviews/${await review()}`)
          .send({ rating: 1 });
        expect(res.status).toBe(401);
      });
    });

    describe("deleting", () => {
      const remove = (
        id: string,
        as = citizen,
        role: "user" | "admin" = "user",
      ) =>
        request(app)
          .delete(`/api/v1/reviews/${id}`)
          .set("Authorization", auth(as, role));

      it("lets the author delete it, and it is gone", async () => {
        const id = await review();
        const res = await remove(id);
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({
          success: true,
          message: "Review deleted successfully",
        });
        expect(await prisma.review.count({ where: { id } })).toBe(0);
        expect((await request(app).get(`/api/v1/reviews/${id}`)).status).toBe(
          404,
        );
      });

      it("refuses anyone else with 403, and keeps it", async () => {
        const id = await review();
        expect((await remove(id, stranger)).status).toBe(403);
        expect((await remove(id, owner)).status).toBe(403);
        expect(await prisma.review.count({ where: { id } })).toBe(1);
      });

      it("lets an admin delete it", async () => {
        const id = await review();
        expect((await remove(id, admin, "admin")).status).toBe(200);
        expect(await prisma.review.count({ where: { id } })).toBe(0);
      });

      it("answers 404 for a review that does not exist", async () => {
        expect((await remove("does-not-exist")).status).toBe(404);
      });

      it("lets the booking be reviewed again once its review is deleted", async () => {
        const id = await book();
        const first = await create({ [bookingField]: id, rating: 3 });
        expect((await remove(first.body.data.id)).status).toBe(200);
        const again = await create({ [bookingField]: id, rating: 5 });
        expect(again.status).toBe(201);
      });

      it("needs a sign-in", async () => {
        const res = await request(app).delete(
          `/api/v1/reviews/${await review()}`,
        );
        expect(res.status).toBe(401);
      });
    });
  },
);
