import {
  AssetCondition,
  BillingRate,
  AssetCategory,
  AssetStatus,
} from "@prisma/client";
import AssetRepo from "./asset.repository";
import { assetCache } from "../../utils/cache-namespaces";
import { currencyForCountry } from "../../utils/currency";
import { fingerprint } from "../../utils/cache.util";
import { v4 as uuidv4 } from "uuid";
import {
  assertListingDescription,
  assertListingImages,
  assertListingPrice,
} from "../../utils/listing-images";
import { assertOwnerAssetMove, ownerCreateAssetStatus } from "./asset-status";
import FileSvc from "../file/file.service";

/** Five minutes, matching venues: listings are browsed far more than edited. */
const ASSET_TTL = 300;

export default class AssetSvc {
  static async createAsset(data: {
    id?: string;
    ownerId: string;
    category: AssetCategory;
    name: string;
    description?: string;
    quantity?: number;
    condition?: AssetCondition;
    price?: number;
    currency?: string;
    /** Where it is; the controller passes it on. Sets the default currency. */
    country?: string | null;
    billingRate?: BillingRate;
    status?: AssetStatus;
    imgIds?: string[];
    videoFileId?: string | null;
  }) {
    const normalized = {
      ...data,
      id: data.id ?? uuidv4(),
      // The column is required; a draft may leave the description empty and
      // the price at 0 until it is published (app#324).
      description: data.description ?? "",
      price: data.price ?? 0,
      quantity: data.quantity ?? 1,
      condition: data.condition ?? AssetCondition.good,
      // Charged in the listing country's currency, so that is the default
      // (api#668, audit INT-04): USD made a web-built listing unpayable.
      currency: data.currency ?? currencyForCountry(data.country),
      // Never live before admin review (api#745): see asset-status.ts.
      status: ownerCreateAssetStatus(data.status),
      billingRate: data.billingRate ?? BillingRate.daily,
    };

    const imgIds = data.imgIds ?? [];
    assertListingImages(normalized.status, imgIds.length);
    assertListingDescription(normalized.status, normalized.description);
    assertListingPrice(normalized.status, normalized.price);

    const assetData = {
      ...normalized,
      imgIds,
      videoFileId: await FileSvc.listingVideo(data.ownerId, data.videoFileId),
    };

    const asset = await AssetRepo.createAsset(assetData);
    return asset;
  }

  static async getAssets(filters?: {
    ownerId?: string;
    category?: AssetCategory;
    city?: string;
    page?: number;
    limit?: number;
  }) {
    // The perk sort and badge enrichment below stay outside: they belong to
    // `passport`, which this namespace does not retire.
    const { assets, total } = await assetCache.cached(
      `all:${fingerprint(filters ?? {})}`,
      ASSET_TTL,
      () => AssetRepo.findAllAssets(filters),
    );
    const { default: PassportSvc } =
      await import("../passport/passport.service");
    const sorted = await PassportSvc.sortByFeaturedPerk(
      assets,
      "gear_featured",
      "ownerId",
    );
    const enriched = await PassportSvc.enrichWithOwnerBadge(
      sorted,
      "gear_verified",
      "ownerId",
    );
    return { assets: enriched, total };
  }

  static async browseAssets(filters: {
    ownerCity?: string;
    maxPrice?: number;
    q?: string;
    category?: AssetCategory;
    page?: number;
    limit: number;
  }) {
    return assetCache.cached(`public:${fingerprint(filters)}`, ASSET_TTL, () =>
      AssetRepo.findPublicAssets(filters),
    );
  }

  static async getAssetById(
    id: string,
    viewer: { viewerId?: string; canSeeAny?: boolean } = {},
  ) {
    const asset = await assetCache.cached(`byId:${id}`, ASSET_TTL, () =>
      AssetRepo.findAssetById(id),
    );
    if (!asset) throw new Error("Asset not found");
    // Deleted or not live (`reserved` is still live): only its owner and
    // admins see it (api#683).
    const live =
      asset.status === AssetStatus.available ||
      asset.status === AssetStatus.reserved;
    const hidden = Boolean(asset.deletedAt) || !live;
    if (hidden && asset.ownerId !== viewer.viewerId && !viewer.canSeeAny) {
      throw new Error("Asset not found");
    }
    const { default: PassportSvc } =
      await import("../passport/passport.service");
    const [enriched] = await PassportSvc.enrichWithOwnerBadge(
      [asset],
      "gear_verified",
      "ownerId",
    );
    return enriched;
  }

  static async updateAsset(
    id: string,
    ownerId: string,
    data: Partial<{
      category: AssetCategory;
      name: string;
      description: string;
      quantity: number;
      condition?: AssetCondition;
      price?: number;
      currency?: string;
      billingRate?: BillingRate;
      status?: AssetStatus;
      imgIds?: string[];
      videoFileId?: string | null;
    }>,
  ) {
    const existing = await AssetRepo.findAssetById(id);
    if (!existing || existing.deletedAt) {
      throw new Error("Asset not found");
    }
    if (existing.ownerId !== ownerId) {
      throw new Error("Unauthorized");
    }
    if (data.status) assertOwnerAssetMove(existing.status, data.status);
    // Checked when the status changes, i.e. on publish, so an older listing
    // that predates the image rule can still be edited in place.
    if (data.status && data.status !== existing.status) {
      assertListingImages(
        data.status,
        data.imgIds?.length ?? existing.images.length,
      );
      assertListingDescription(
        data.status,
        data.description ?? existing.description,
      );
      assertListingPrice(
        data.status,
        data.price !== undefined ? data.price : Number(existing.price),
      );
    } else if (data.price !== undefined) {
      assertListingPrice(data.status ?? existing.status, data.price);
    }

    const updated = await AssetRepo.updateAsset(id, {
      ...data,
      videoFileId: await FileSvc.listingVideo(ownerId, data.videoFileId),
    });
    if (
      data.status &&
      data.status !== existing.status &&
      ["draft", "pending", "archived", "rejected"].includes(data.status)
    ) {
      await import("../event-transaction/event-conflict.service")
        .then(({ default: ConflictSvc }) =>
          ConflictSvc.notifyListingGone("asset", id),
        )
        .catch((err) =>
          console.error(`Conflict alert failed for asset ${id}`, err),
        );
    }
    return updated;
  }

  static async deleteAsset(id: string, requesterId: string) {
    const asset = await AssetRepo.findAssetById(id);

    if (!asset) {
      throw new Error("Asset not found");
    }

    // Only the owner can delete
    if (asset.ownerId !== requesterId) {
      throw new Error("You are not authorized to delete this asset");
    }

    await AssetRepo.deleteAsset(id);
    await import("../event-transaction/event-conflict.service")
      .then(({ default: ConflictSvc }) =>
        ConflictSvc.notifyListingGone("asset", id),
      )
      .catch((err) =>
        console.error(`Conflict alert failed for asset ${id}`, err),
      );
    return { message: "Asset deleted successfully" };
  }

  /**
   * Every asset, for the admin console. Gated on `queue:read` at the route.
   *
   * Pass-through. It exists so controllers reach the data layer through a
   * service, which `tools/validate-architecture.mjs` enforces.
   */
  static async findAllAssetsAdmin(filters?: {
    ownerId?: string;
    category?: string;
    status?: AssetStatus;
  }) {
    return assetCache.cached(
      `admin:${fingerprint(filters ?? {})}`,
      ASSET_TTL,
      () => AssetRepo.findAllAssetsAdmin(filters),
    );
  }
}
