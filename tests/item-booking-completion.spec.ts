import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * api#984: gear and service bookings complete on their own, which starts
 * their payouts. Which ones are due is payout.protection-period.integration
 * .test.ts. Each completes in one guarded write, so one that changed meanwhile
 * (a dispute, an extension, the owner) is left alone.
 */

const serviceRepo = vi.hoisted(() => ({
  findDueToComplete: vi.fn(),
  completeDue: vi.fn(),
}));
vi.mock("../src/modules/service-booking/service-booking.repository", () => ({
  default: serviceRepo,
}));
const assetRepo = vi.hoisted(() => ({
  findDueToComplete: vi.fn(),
  completeDue: vi.fn(),
}));
vi.mock("../src/modules/asset-booking/asset-booking.repository", () => ({
  default: assetRepo,
}));
const payouts = vi.hoisted(() => ({
  createPayoutsForServiceBooking: vi.fn(),
  createPayoutsForAssetBooking: vi.fn(),
}));
vi.mock("../src/modules/payout/payout.service", () => ({ default: payouts }));
vi.mock("../src/modules/users/specialization.service", () => ({
  default: { checkProviderService: vi.fn(), checkProviderAsset: vi.fn() },
}));

import ServiceBookingSvc from "../src/modules/service-booking/service-booking.service";
import AssetBookingSvc from "../src/modules/asset-booking/asset-booking.service";

const now = new Date("2030-03-10T12:00:00Z");
const from = new Date("2030-01-01T00:00:00Z");

beforeEach(() => {
  vi.clearAllMocks();
  payouts.createPayoutsForServiceBooking.mockResolvedValue(undefined);
  payouts.createPayoutsForAssetBooking.mockResolvedValue(undefined);
});

describe.each([
  {
    kind: "service",
    svc: ServiceBookingSvc,
    repo: serviceRepo,
    payout: payouts.createPayoutsForServiceBooking,
    row: { serviceId: "x1", service: { ownerId: "owner" } },
  },
  {
    kind: "gear",
    svc: AssetBookingSvc,
    repo: assetRepo,
    payout: payouts.createPayoutsForAssetBooking,
    row: { assetId: "x1", asset: { ownerId: "owner" } },
  },
])("$kind bookings", ({ svc, repo, payout, row }) => {
  it("asks for the ones due by now", async () => {
    repo.findDueToComplete.mockResolvedValue([]);

    expect(await svc.completeOver(now, 20, from)).toBe(0);

    // No list of ids: the job takes every booking that is due.
    expect(repo.findDueToComplete).toHaveBeenCalledWith(
      now,
      20,
      from,
      undefined,
    );
    expect(repo.completeDue).not.toHaveBeenCalled();
  });

  it("completes each due booking, and pays it", async () => {
    repo.findDueToComplete.mockResolvedValue([{ id: "b1" }, { id: "b2" }]);
    repo.completeDue.mockImplementation(async (id: string) => ({
      id,
      userId: "customer",
      ...row,
    }));

    expect(await svc.completeOver(now, 20, from)).toBe(2);

    expect(repo.completeDue).toHaveBeenCalledWith("b1", now);
    expect(repo.completeDue).toHaveBeenCalledWith("b2", now);
    expect(payout).toHaveBeenCalledWith("b1");
    expect(payout).toHaveBeenCalledWith("b2");
  });

  it("leaves one that changed meanwhile, and pays nothing for it", async () => {
    repo.findDueToComplete.mockResolvedValue([{ id: "b1" }]);
    repo.completeDue.mockResolvedValue(null);

    expect(await svc.completeOver(now, 20, from)).toBe(0);

    expect(payout).not.toHaveBeenCalled();
  });

  it("still completes when its payout fails; the payout sweep sends it", async () => {
    repo.findDueToComplete.mockResolvedValue([{ id: "b1" }]);
    repo.completeDue.mockResolvedValue({ id: "b1", userId: "c", ...row });
    payout.mockRejectedValue(new Error("Stripe down"));
    vi.spyOn(console, "error").mockImplementation(() => {});

    expect(await svc.completeOver(now, 20, from)).toBe(1);
  });
});
