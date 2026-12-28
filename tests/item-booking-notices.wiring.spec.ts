import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * The booking services send the notices at the right moments (api#977): a paid
 * booking and a reported problem tell the Supplier. The words live in
 * item-booking-notices.spec.ts.
 */

const notices = vi.hoisted(() => ({
  noticeItemBookingPaid: vi.fn(),
  noticeItemBookingDisputed: vi.fn(),
  noticeItemBookingRuled: vi.fn(),
}));
vi.mock("../src/modules/payment/item-booking-notices", () => notices);

const repo = vi.hoisted(() => ({
  findById: vi.fn(),
  dispute: vi.fn(),
  confirmPayment: vi.fn(),
}));
vi.mock("../src/modules/service-booking/service-booking.repository", () => ({
  default: repo,
}));
vi.mock("../src/modules/asset-booking/asset-booking.repository", () => ({
  default: repo,
}));
vi.mock("../src/modules/payment/item-payment", () => ({
  verifyItemPayment: vi.fn(async () => {}),
}));
vi.mock("stripe", () => ({ default: class {} }));
vi.mock("../src/utils/redis.util", () => ({
  default: { getClient: () => null },
}));
vi.mock("../src/utils/emails/confirmation", () => ({
  sendBookingConfirmationEmail: vi.fn(async () => {}),
}));
vi.mock("../src/utils/prisma", () => ({
  connectToPrisma: vi.fn(async () => {}),
  prisma: { payment: { upsert: vi.fn(async () => ({})) } },
}));

import ServiceBookingSvc from "../src/modules/service-booking/service-booking.service";
import AssetBookingSvc from "../src/modules/asset-booking/asset-booking.service";

const row = (item: "service" | "asset") => ({
  id: "b1",
  userId: "cit",
  status: "confirmed",
  paymentStatus: "unpaid",
  paymentTransactionId: null,
  totalAmount: { toNumber: () => 100 },
  discountAmount: { toNumber: () => 0 },
  voucherId: null,
  user: { email: null },
  scheduledDate: new Date("2027-06-10T10:00:00Z"),
  [item]: { ownerId: "sup", name: "Thing", currency: "PHP", country: "PH" },
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe.each([
  ["service", ServiceBookingSvc],
  ["asset", AssetBookingSvc],
] as const)("a %s booking", (kind, Svc) => {
  it("tells the Supplier once it is paid", async () => {
    repo.findById.mockResolvedValue(row(kind));
    repo.confirmPayment.mockResolvedValue({ id: "b1", status: "confirmed" });

    await Svc.confirmPayment("b1", "pi_1", "card", "cit");

    expect(notices.noticeItemBookingPaid).toHaveBeenCalledWith(kind, {
      id: "b1",
      ownerId: "sup",
      name: "Thing",
    });
  });

  it("does not tell them when the payment was already settled", async () => {
    repo.findById.mockResolvedValue({
      ...row(kind),
      paymentStatus: "paid",
      paymentTransactionId: "pi_1",
    });

    await Svc.confirmPayment("b1", "pi_1", "card", "cit");

    expect(notices.noticeItemBookingPaid).not.toHaveBeenCalled();
  });

  it("tells the Supplier when the Citizen reports a problem", async () => {
    repo.findById.mockResolvedValue(row(kind));
    repo.dispute.mockResolvedValue({ id: "b1", status: "disputed" });

    await Svc.dispute("b1", "cit", "No show");

    expect(notices.noticeItemBookingDisputed).toHaveBeenCalledWith(
      kind,
      { id: "b1", ownerId: "sup", name: "Thing" },
      "No show",
    );
  });

  it("tells no one when the report is refused", async () => {
    repo.findById.mockResolvedValue({ ...row(kind), status: "completed" });

    await expect(Svc.dispute("b1", "cit", "late")).rejects.toThrow();

    expect(notices.noticeItemBookingDisputed).not.toHaveBeenCalled();
  });
});
