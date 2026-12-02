import { describe, it, expect } from "vitest";
import {
  assertOwnerServiceMove,
  canOwnerMoveService,
  canSeeUnlistedService,
  ownerCreateStatus,
} from "../src/modules/service/service-status";

/**
 * What a service's owner may do with its status: turn an approved service on
 * and off, send a draft for review — never put it live without approval.
 */

describe("canOwnerMoveService", () => {
  it.each([
    ["available", "paused"],
    ["paused", "available"],
    ["available", "archived"],
    ["paused", "archived"],
    ["archived", "available"],
    ["archived", "paused"],
    ["draft", "pending"],
    ["rejected", "pending"],
    ["pending", "draft"],
    ["paused", "paused"],
  ] as const)("lets the owner move %s → %s", (from, to) => {
    expect(canOwnerMoveService(from, to)).toBe(true);
  });

  it.each([
    ["draft", "available"],
    ["pending", "available"],
    ["rejected", "available"],
    ["draft", "paused"],
    ["pending", "rejected"],
    ["available", "rejected"],
    ["available", "pending"],
    ["paused", "draft"],
  ] as const)("refuses %s → %s", (from, to) => {
    expect(canOwnerMoveService(from, to)).toBe(false);
  });
});

describe("assertOwnerServiceMove", () => {
  it("answers 403 INVALID_STATUS_TRANSITION", () => {
    expect(() => assertOwnerServiceMove("draft", "available")).toThrow(
      expect.objectContaining({
        status: 403,
        code: "INVALID_STATUS_TRANSITION",
      }),
    );
  });
});

describe("ownerCreateStatus", () => {
  it("keeps a draft a draft", () => {
    expect(ownerCreateStatus(undefined)).toBe("draft");
    expect(ownerCreateStatus("draft")).toBe("draft");
  });

  it("sends anything else for review instead of putting it live", () => {
    expect(ownerCreateStatus("available")).toBe("pending");
    expect(ownerCreateStatus("pending")).toBe("pending");
    expect(ownerCreateStatus("paused")).toBe("pending");
  });
});

describe("canSeeUnlistedService", () => {
  const service = { ownerId: "owner" };
  it("shows it to its owner and to a reviewer only", () => {
    expect(canSeeUnlistedService(service, null)).toBe(false);
    expect(
      canSeeUnlistedService(service, { userId: "someone", canReview: false }),
    ).toBe(false);
    expect(
      canSeeUnlistedService(service, { userId: "owner", canReview: false }),
    ).toBe(true);
    expect(
      canSeeUnlistedService(service, { userId: "admin", canReview: true }),
    ).toBe(true);
  });
});
