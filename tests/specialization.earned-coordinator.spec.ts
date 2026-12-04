import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * api#608: Event coordinators is never earned from bookings and reviews. Before
 * this, a Provider listing a service in `event_coordinators` earned the
 * specialty after 3 completed bookings with 3 reviews averaging 4+, and with
 * it the authority to be appointed to events, skipping the background
 * clearance. Other specialties are still earned the same way.
 */

const m = vi.hoisted(() => ({
  service: { findUnique: vi.fn() },
  serviceBooking: { count: vi.fn() },
  review: { aggregate: vi.fn() },
  foxerSpecialization: { findUnique: vi.fn(), create: vi.fn() },
}));

vi.mock("../src/utils/prisma", () => ({ prisma: m }));

import SpecializationSvc from "../src/modules/users/specialization.service";

beforeEach(() => {
  vi.clearAllMocks();
  // Comfortably past the thresholds: 10 completed bookings, 10 reviews at 5.
  m.serviceBooking.count.mockResolvedValue(10);
  m.review.aggregate.mockResolvedValue({
    _avg: { rating: 5 },
    _count: { id: 10 },
  });
  m.foxerSpecialization.findUnique.mockResolvedValue(null);
});

describe("earning a Provider specialty from a completed service booking", () => {
  it("never earns event_coordinators, however many bookings and reviews", async () => {
    m.service.findUnique.mockResolvedValue({ category: "event_coordinators" });

    await SpecializationSvc.checkProviderService("svc-1", "provider-1");

    expect(m.foxerSpecialization.create).not.toHaveBeenCalled();
  });

  it("still earns an ordinary specialty past the thresholds", async () => {
    m.service.findUnique.mockResolvedValue({ category: "photography" });

    await SpecializationSvc.checkProviderService("svc-1", "provider-1");

    expect(m.foxerSpecialization.create).toHaveBeenCalledWith({
      data: {
        userId: "provider-1",
        roleType: "providerFoxer",
        category: "photography",
        source: "earned",
      },
    });
  });
});
