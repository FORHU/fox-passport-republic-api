import { describe, it, expect, vi, afterEach } from "vitest";
import { canOwnerMoveAsset } from "../src/modules/asset/asset-status";
import AssetSvc from "../src/modules/asset/asset.service";
import AssetRepo from "../src/modules/asset/asset.repository";

/**
 * api#745: gear's owner can't put it live without admin review. Same rule as
 * Services (service-status.spec.ts).
 */

afterEach(() => vi.restoreAllMocks());

describe("canOwnerMoveAsset", () => {
  it.each([
    ["draft", "pending"],
    ["pending", "draft"],
    ["available", "archived"],
    ["archived", "available"],
    ["available", "reserved"],
  ] as const)("allows %s → %s", (from, to) => {
    expect(canOwnerMoveAsset(from, to)).toBe(true);
  });

  it.each([
    ["draft", "available"],
    ["pending", "available"],
    ["rejected", "available"],
    ["available", "rejected"],
  ] as const)("refuses %s → %s", (from, to) => {
    expect(canOwnerMoveAsset(from, to)).toBe(false);
  });
});

describe("AssetSvc", () => {
  it("saves gear created as available as pending", async () => {
    const spy = vi
      .spyOn(AssetRepo, "createAsset")
      .mockImplementation(async (d: unknown) => d as never);
    await AssetSvc.createAsset({
      ownerId: "u1",
      name: "Stage Lights",
      category: "lighting",
      description: "Four LED par lights with stands.",
      price: 3000,
      imgIds: ["img-1"],
      status: "available",
    } as never);
    expect((spy.mock.calls[0][0] as { status: string }).status).toBe("pending");
  });

  it("refuses an owner's edit from pending to available", async () => {
    vi.spyOn(AssetRepo, "findAssetById").mockResolvedValue({
      id: "a1",
      ownerId: "u1",
      status: "pending",
      deletedAt: null,
    } as never);
    const update = vi.spyOn(AssetRepo, "updateAsset");
    await expect(
      AssetSvc.updateAsset("a1", "u1", { status: "available" }),
    ).rejects.toMatchObject({ status: 403, code: "INVALID_STATUS_TRANSITION" });
    expect(update).not.toHaveBeenCalled();
  });
});
