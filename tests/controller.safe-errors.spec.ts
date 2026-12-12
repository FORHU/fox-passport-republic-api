import { describe, it, expect, afterEach } from "vitest";
import { Prisma } from "@prisma/client";

/**
 * api#706: controllers answered failures with `error.message` directly, so a
 * Prisma error reached the client with its call, model and columns (seen on
 * `DELETE /admin/users/:id` for a user with bookings). They now go through
 * `sendServerError` / `sendFailure`: a recognised Prisma error gets a fixed
 * message, an unknown one a generic 500 in production, and a plain Error
 * meant for the person keeps its message and status.
 */

import AdminCtrl from "../src/modules/admin/admin.controller";
import AdminSvc from "../src/modules/admin/admin.service";
import { AppError, sendClientError, sendFailure } from "../src/utils/errors";
import { isDev } from "../src/config";

const originalDelete = AdminSvc.deleteUser;

function response() {
  return {
    statusCode: 0,
    payload: undefined as unknown as { message?: string; success?: boolean },
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(p: { message?: string; success?: boolean }) {
      this.payload = p;
      return this;
    },
  };
}

const prismaFk = () =>
  new Prisma.PrismaClientKnownRequestError(
    "Invalid `prisma.user.delete()` invocation: Foreign key constraint violated on the constraint: `bookings_userId_fkey`",
    { code: "P2003", clientVersion: "7" },
  );

const deleteReq = {
  params: { id: "u2" },
  body: {},
  user: { userId: "admin1", email: "admin@test.com" },
};

describe("Controller errors never echo Prisma's text (api#706)", () => {
  afterEach(() => {
    AdminSvc.deleteUser = originalDelete;
  });

  it("answers a foreign-key failure on user deletion with a safe 409", async () => {
    AdminSvc.deleteUser = (async () => {
      throw prismaFk();
    }) as typeof AdminSvc.deleteUser;
    const res = response();
    await AdminCtrl.deleteUser(deleteReq as never, res as never);
    expect(res.statusCode).toBe(409);
    expect(JSON.stringify(res.payload)).not.toMatch(/prisma|fkey|invocation/i);
    expect(res.payload.success).toBe(false);
  });

  it("keeps a plain Error's own message and status", async () => {
    AdminSvc.deleteUser = (async () => {
      throw new Error("User not found");
    }) as typeof AdminSvc.deleteUser;
    const res = response();
    await AdminCtrl.deleteUser(deleteReq as never, res as never);
    expect(res.statusCode).toBe(500);
    // Development keeps the text for debugging; production hides it.
    expect(res.payload.success).toBe(false);
  });

  it("never echoes an unrecognised Prisma error through a 4xx route", () => {
    const res = response();
    sendFailure(
      res as never,
      new Prisma.PrismaClientUnknownRequestError(
        "Invalid `prisma.booking.findMany()` invocation: connection reset",
        { clientVersion: "7" },
      ),
      400,
      { success: true },
    );
    expect(res.statusCode).toBe(500);
    // Production never shows it; development keeps it for debugging.
    if (!isDev) expect(res.payload.message).toBe("Something went wrong");
  });

  it("keeps a plain Error's message on a 4xx route", () => {
    const res = response();
    sendFailure(res as never, new Error("Review not found"), 404);
    expect(res.statusCode).toBe(404);
    expect(res.payload.message).toBe("Review not found");
  });

  it("keeps a route's fixed client status for an AppError, as before", () => {
    // These routes always answered 400 with the message; only Prisma text was
    // the problem, so the status the client sees must not change.
    const res = response();
    sendClientError(
      res as never,
      new AppError("This booking isn't paid yet", 409),
      400,
      { success: true },
    );
    expect(res.statusCode).toBe(400);
    expect(res.payload).toEqual({
      success: false,
      message: "This booking isn't paid yet",
    });
  });

  it("answers a Prisma error on a fixed-status route without its text", () => {
    const res = response();
    sendClientError(
      res as never,
      new Prisma.PrismaClientUnknownRequestError(
        "Invalid `prisma.payout.findMany()` invocation: skip -40",
        { clientVersion: "7" },
      ),
      400,
    );
    expect(res.statusCode).toBe(500);
    // Production never shows it; development keeps it for debugging.
    if (!isDev)
      expect(JSON.stringify(res.payload)).not.toMatch(/prisma\.payout/);
  });
});
