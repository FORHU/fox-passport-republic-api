import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Gear and Talent listings may be saved as drafts with no image or
 * description, so an owner can keep their progress; publishing (any status
 * past draft) needs both. The same rule holds on create and on update, for
 * assets and services alike.
 */

const assetRepo = vi.hoisted(() => ({
  createAsset: vi.fn(async (d: unknown) => d),
  findAssetById: vi.fn(),
  updateAsset: vi.fn(async (_id: string, d: unknown) => d),
}));
const serviceRepo = vi.hoisted(() => ({
  createService: vi.fn(async (d: unknown) => d),
  getServiceById: vi.fn(),
  updateService: vi.fn(async (_id: string, d: unknown) => d),
}));

vi.mock("../src/modules/asset/asset.repository", () => ({
  default: assetRepo,
}));
vi.mock("../src/modules/service/service.repository", () => ({
  default: serviceRepo,
}));
vi.mock("../src/utils/cache-namespaces", () => ({
  assetCache: { cached: vi.fn() },
  serviceCache: { cached: vi.fn() },
}));

import AssetSvc from "../src/modules/asset/asset.service";
import ServiceSvc from "../src/modules/service/service.service";
import {
  assertListingDescription,
  assertListingImages,
  assertListingPrice,
  PUBLISH_NEEDS_DESCRIPTION,
  PUBLISH_NEEDS_IMAGE,
  PUBLISH_NEEDS_PRICE,
} from "../src/utils/listing-images";

const asset = {
  ownerId: "u1",
  category: "sound_system" as never,
  name: "Speaker",
  price: 1,
};
const service = {
  ownerId: "u1",
  category: "other" as never,
  name: "Photography",
  city: "N/A",
  country: "PH",
  price: 1,
};

beforeEach(() => vi.clearAllMocks());

describe("assertListingImages", () => {
  it("lets a draft have no image", () => {
    expect(() => assertListingImages("draft", 0)).not.toThrow();
  });

  it("needs an image for anything past draft", () => {
    expect(() => assertListingImages("pending", 0)).toThrow(
      PUBLISH_NEEDS_IMAGE,
    );
    expect(() => assertListingImages("available", 1)).not.toThrow();
  });

  it("caps a listing at five images", () => {
    expect(() => assertListingImages("draft", 6)).toThrow(/maximum of 5/);
  });
});

describe("assertListingDescription", () => {
  it("lets a draft have no description", () => {
    expect(() => assertListingDescription("draft", "")).not.toThrow();
    expect(() => assertListingDescription("draft", undefined)).not.toThrow();
  });

  it("needs a description for anything past draft", () => {
    expect(() => assertListingDescription("pending", "")).toThrow(
      PUBLISH_NEEDS_DESCRIPTION,
    );
    expect(() => assertListingDescription("pending", "   ")).toThrow(
      PUBLISH_NEEDS_DESCRIPTION,
    );
    expect(() => assertListingDescription("pending", null)).toThrow(
      PUBLISH_NEEDS_DESCRIPTION,
    );
    expect(() =>
      assertListingDescription("available", "A loud speaker"),
    ).not.toThrow();
  });
});

describe("assertListingPrice", () => {
  it("lets a draft have no price or 0", () => {
    expect(() => assertListingPrice("draft", 0)).not.toThrow();
    expect(() => assertListingPrice("draft", undefined)).not.toThrow();
    expect(() => assertListingPrice("draft", null)).not.toThrow();
  });

  it("needs a price greater than 0 for anything past draft", () => {
    expect(() => assertListingPrice("pending", 0)).toThrow(PUBLISH_NEEDS_PRICE);
    expect(() => assertListingPrice("available", undefined)).toThrow(
      PUBLISH_NEEDS_PRICE,
    );
    expect(() => assertListingPrice("available", 500)).not.toThrow();
  });
});

describe.each([
  ["asset", () => AssetSvc.createAsset(asset), assetRepo.createAsset],
  [
    "service",
    () => ServiceSvc.createService(service),
    serviceRepo.createService,
  ],
])("creating a %s", (_name, createDraft, repoCreate) => {
  it("saves a draft with no image", async () => {
    await createDraft();
    expect(repoCreate).toHaveBeenCalledWith(
      expect.objectContaining({ status: "draft", imgIds: [] }),
    );
  });

  it("saves a draft with only a title, its description empty", async () => {
    await createDraft();
    expect(repoCreate).toHaveBeenCalledWith(
      expect.objectContaining({ name: expect.any(String), description: "" }),
    );
  });
});

describe("creating a draft without a price or location (app#324)", () => {
  it("stores asset draft with price 0 when omitted", async () => {
    await AssetSvc.createAsset({
      ownerId: "u1",
      category: "sound_system" as never,
      name: "Speaker",
    });
    expect(assetRepo.createAsset).toHaveBeenCalledWith(
      expect.objectContaining({ status: "draft", price: 0 }),
    );
  });

  it("stores service draft with price 0 and empty city/country when omitted", async () => {
    await ServiceSvc.createService({
      ownerId: "u1",
      category: "other" as never,
      name: "Photography",
    });
    expect(serviceRepo.createService).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "draft",
        price: 0,
        city: "",
        country: "",
      }),
    );
  });

  it("refuses creating a non-draft asset with price 0", async () => {
    await expect(
      AssetSvc.createAsset({
        ...asset,
        description: "A loud speaker",
        price: 0,
        status: "pending" as never,
        imgIds: ["f1"],
      }),
    ).rejects.toThrow(PUBLISH_NEEDS_PRICE);
    expect(assetRepo.createAsset).not.toHaveBeenCalled();
  });

  it("refuses creating a non-draft service with price 0", async () => {
    await expect(
      ServiceSvc.createService({
        ...service,
        description: "Event photos",
        price: 0,
        status: "pending" as never,
        imgIds: ["f1"],
      }),
    ).rejects.toThrow(PUBLISH_NEEDS_PRICE);
    expect(serviceRepo.createService).not.toHaveBeenCalled();
  });
});

describe("creating past draft without a description", () => {
  it("is refused for an asset", async () => {
    await expect(
      AssetSvc.createAsset({
        ...asset,
        status: "pending" as never,
        imgIds: ["f1"],
      }),
    ).rejects.toThrow(PUBLISH_NEEDS_DESCRIPTION);
    expect(assetRepo.createAsset).not.toHaveBeenCalled();
  });

  it("is refused for a service", async () => {
    await expect(
      ServiceSvc.createService({
        ...service,
        status: "pending" as never,
        imgIds: ["f1"],
      }),
    ).rejects.toThrow(PUBLISH_NEEDS_DESCRIPTION);
    expect(serviceRepo.createService).not.toHaveBeenCalled();
  });

  it("is allowed once a description is given", async () => {
    await ServiceSvc.createService({
      ...service,
      description: "Event photos",
      status: "pending" as never,
      imgIds: ["f1"],
    });
    expect(serviceRepo.createService).toHaveBeenCalledWith(
      expect.objectContaining({ description: "Event photos" }),
    );
  });
});

describe("creating past draft without an image", () => {
  it("is refused for an asset", async () => {
    await expect(
      AssetSvc.createAsset({ ...asset, status: "pending" as never }),
    ).rejects.toThrow(PUBLISH_NEEDS_IMAGE);
    expect(assetRepo.createAsset).not.toHaveBeenCalled();
  });

  it("is refused for a service", async () => {
    await expect(
      ServiceSvc.createService({ ...service, status: "pending" as never }),
    ).rejects.toThrow(PUBLISH_NEEDS_IMAGE);
    expect(serviceRepo.createService).not.toHaveBeenCalled();
  });
});

describe.each([
  [
    "asset",
    assetRepo.findAssetById,
    assetRepo.updateAsset,
    (data: object) => AssetSvc.updateAsset("a1", "u1", data),
  ],
  [
    "service",
    serviceRepo.getServiceById,
    serviceRepo.updateService,
    (data: object) => ServiceSvc.updateService("a1", "u1", data),
  ],
])("updating a %s", (_name, find, repoUpdate, update) => {
  const draft = {
    id: "a1",
    ownerId: "u1",
    status: "draft",
    description: "A loud speaker",
    price: 500,
    images: [],
  };
  const titleOnly = { ...draft, description: "", images: [{ id: "f1" }] };
  const unpriced = { ...draft, price: 0, images: [{ id: "f1" }] };

  it("refuses to publish a draft that has no image", async () => {
    find.mockResolvedValue(draft);
    await expect(update({ status: "pending" })).rejects.toThrow(
      PUBLISH_NEEDS_IMAGE,
    );
    expect(repoUpdate).not.toHaveBeenCalled();
  });

  it("publishes a draft when the image comes with it", async () => {
    find.mockResolvedValue(draft);
    await update({ status: "pending", imgIds: ["f1"] });
    expect(repoUpdate).toHaveBeenCalledWith("a1", {
      status: "pending",
      imgIds: ["f1"],
    });
  });

  it("publishes a draft that already has an image", async () => {
    find.mockResolvedValue({ ...draft, images: [{ id: "f1" }] });
    await update({ status: "pending" });
    expect(repoUpdate).toHaveBeenCalled();
  });

  it("refuses to publish a draft that has no description", async () => {
    find.mockResolvedValue(titleOnly);
    await expect(update({ status: "pending" })).rejects.toThrow(
      PUBLISH_NEEDS_DESCRIPTION,
    );
    expect(repoUpdate).not.toHaveBeenCalled();
  });

  it("publishes a draft when the description comes with it", async () => {
    find.mockResolvedValue(titleOnly);
    await update({ status: "pending", description: "A loud speaker" });
    expect(repoUpdate).toHaveBeenCalled();
  });

  it("keeps editing a draft without a description", async () => {
    find.mockResolvedValue(titleOnly);
    await update({ name: "Renamed", status: "draft" });
    expect(repoUpdate).toHaveBeenCalled();
  });

  it("still edits an older live listing with a blank description", async () => {
    find.mockResolvedValue({ ...titleOnly, status: "available" });
    await update({ name: "Renamed", status: "available" });
    expect(repoUpdate).toHaveBeenCalled();
  });

  it("keeps editing a draft without an image", async () => {
    find.mockResolvedValue(draft);
    await update({ name: "Renamed", status: "draft" });
    expect(repoUpdate).toHaveBeenCalled();
  });

  it("still edits an older live listing that has no image", async () => {
    find.mockResolvedValue({ ...draft, status: "available" });
    await update({ name: "Renamed", status: "available" });
    expect(repoUpdate).toHaveBeenCalled();
  });

  it("refuses to publish an unpriced draft", async () => {
    find.mockResolvedValue(unpriced);
    await expect(update({ status: "pending" })).rejects.toThrow(
      PUBLISH_NEEDS_PRICE,
    );
    expect(repoUpdate).not.toHaveBeenCalled();
  });

  it("publishes an unpriced draft when a positive price comes with it", async () => {
    find.mockResolvedValue(unpriced);
    await update({ status: "pending", price: 1500 });
    expect(repoUpdate).toHaveBeenCalled();
  });

  it("keeps editing an unpriced draft at price 0", async () => {
    find.mockResolvedValue(unpriced);
    await update({ name: "Renamed", price: 0, status: "draft" });
    expect(repoUpdate).toHaveBeenCalled();
  });
});
