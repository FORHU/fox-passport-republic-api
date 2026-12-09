import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Request, Response } from "express";

/**
 * POST /v1/match-requests and its quotation take the ids records really have
 * (api#618): an account made by sign-up has a Better Auth id, not a UUID.
 */

const submit = vi.hoisted(() => vi.fn(async () => ({ id: "r1" })));
const sendQuote = vi.hoisted(() => vi.fn(async () => ({ id: "q1" })));
vi.mock("../src/modules/match-request/match-request.service", () => ({
  default: { submit, sendQuote },
}));

import MatchRequestCtrl from "../src/modules/match-request/match-request.controller";

type Res = { statusCode: number; body: any };

function fakeRes() {
  return {
    statusCode: 0,
    body: undefined as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
  };
}

const call = async (
  handler: (req: Request, res: Response) => Promise<unknown>,
  body: Record<string, unknown>,
): Promise<Res> => {
  const res = fakeRes();
  const req = {
    user: { userId: "c1" },
    params: { id: "r1" },
    body,
  } as unknown as Request;
  await handler(req, res as unknown as Response);
  return res as Res;
};

// Better Auth's id shape: 32 letters and digits.
const SIGN_UP_ID = "4ej3h17nim7igno9AAAfdeqHkGOT57xD";
const request = {
  kind: "own_idea",
  placeId: "place-seed-1",
  startAt: new Date(Date.now() + 86_400_000).toISOString(),
  guestCount: 10,
};

describe("match request ids (api#618)", () => {
  beforeEach(() => {
    submit.mockClear();
    sendQuote.mockClear();
  });

  it("sends to an Event Foxer whose id isn't a UUID", async () => {
    const res = await call(MatchRequestCtrl.submit, {
      ...request,
      foxerId: SIGN_UP_ID,
    });
    expect(res.statusCode).toBe(201);
    expect(submit).toHaveBeenCalledWith(
      "c1",
      expect.objectContaining({ foxerId: SIGN_UP_ID, placeId: "place-seed-1" }),
    );
  });

  it("takes a package and a venue by their own ids", async () => {
    const res = await call(MatchRequestCtrl.submit, {
      ...request,
      kind: "package",
      placeId: undefined,
      templateId: "pkg-seed-7",
      venueId: "venue-seed-3",
      foxerId: SIGN_UP_ID,
    });
    expect(res.statusCode).toBe(201);
  });

  it("still needs a Foxer, and refuses an empty or oversized id", async () => {
    for (const foxerId of [undefined, "", " ", "x".repeat(101)]) {
      const res = await call(MatchRequestCtrl.submit, { ...request, foxerId });
      expect(res.statusCode).toBe(400);
    }
    expect(submit).not.toHaveBeenCalled();
  });

  it("quotes a listing whose id isn't a UUID", async () => {
    const res = await call(MatchRequestCtrl.sendQuote, {
      lines: [{ kind: "service", listingId: "svc-seed-2", price: 1500 }],
    });
    expect(res.statusCode).toBe(201);
    expect(sendQuote).toHaveBeenCalledWith(
      "r1",
      "c1",
      expect.objectContaining({
        lines: [expect.objectContaining({ listingId: "svc-seed-2" })],
      }),
    );
  });
});
