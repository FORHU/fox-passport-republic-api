import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Gear and service bookings tell the Supplier when one is paid or reported, and
 * both sides how an admin ruled (api#977). A notice that can't be written must
 * never undo what already happened.
 */

const create = vi.hoisted(() => vi.fn());
vi.mock("../src/modules/notifications/user-notification.service", () => ({
  default: { create },
}));

import {
  noticeItemBookingDisputed,
  noticeItemBookingPaid,
  noticeItemBookingRuled,
} from "../src/modules/payment/item-booking-notices";

beforeEach(() => {
  vi.clearAllMocks();
  create.mockResolvedValue({});
});

describe("a paid booking", () => {
  it("tells the Supplier, with a link to the booking", () => {
    noticeItemBookingPaid("service", {
      id: "b1",
      ownerId: "sup",
      name: "Photo shoot",
    });
    expect(create).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "sup",
        type: "item_booking_paid",
        metadata: { link: "/booking/fulfillment/service/b1" },
      }),
    );
    expect(create.mock.calls[0][0].message).toContain("Photo shoot");
  });

  it("sends nothing when the listing has no owner", () => {
    noticeItemBookingPaid("asset", { id: "b1", ownerId: null });
    expect(create).not.toHaveBeenCalled();
  });
});

describe("a reported problem", () => {
  it("tells the Supplier, with the reason when there is one", () => {
    noticeItemBookingDisputed(
      "asset",
      { id: "b2", ownerId: "sup", name: "Speaker" },
      "  It never arrived  ",
    );
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "sup",
        type: "item_booking_disputed",
        metadata: { link: "/booking/fulfillment/asset/b2" },
      }),
    );
    expect(create.mock.calls[0][0].message).toContain(": It never arrived.");
  });

  it("still tells the Supplier when no reason was given", () => {
    noticeItemBookingDisputed("asset", { id: "b2", ownerId: "sup" });
    expect(create.mock.calls[0][0].message).not.toContain(":");
  });
});

describe("an admin's ruling", () => {
  const b = { id: "b3", userId: "cit", ownerId: "sup", name: "Lights" };

  it("for the Citizen: both are told, and the Citizen hears of the refund", () => {
    noticeItemBookingRuled("asset", b, true);
    const sent = create.mock.calls.map((c) => c[0]);
    expect(sent.map((n) => n.userId).sort()).toEqual(["cit", "sup"]);
    expect(sent.every((n) => n.type === "item_booking_dispute_settled")).toBe(
      true,
    );
    expect(sent.find((n) => n.userId === "cit").message).toContain("refunded");
  });

  it("for the Supplier: both are told the booking stands", () => {
    noticeItemBookingRuled("asset", b, false);
    const sent = create.mock.calls.map((c) => c[0]);
    expect(sent).toHaveLength(2);
    expect(sent.find((n) => n.userId === "cit").message).toContain("stands");
    expect(sent.find((n) => n.userId === "sup").message).toContain("stands");
  });
});

it("a notice that fails to save is logged, not thrown", async () => {
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  create.mockRejectedValue(new Error("db down"));
  expect(() =>
    noticeItemBookingPaid("service", { id: "b1", ownerId: "sup" }),
  ).not.toThrow();
  await new Promise((r) => setImmediate(r));
  expect(err).toHaveBeenCalled();
  err.mockRestore();
});
