/** The most images a Gear or Talent listing may carry. */
export const MAX_LISTING_IMAGES = 5;

/**
 * A listing's one optional video (Venue, Gear, Talent, event package), as
 * read back to clients: enough to play it. Its poster sits beside it at the
 * same key with `.jpg`, as for feed videos.
 */
export const LISTING_VIDEO = { select: { id: true, url: true } } as const;

export const PUBLISH_NEEDS_IMAGE = "Add at least one image before publishing";

/**
 * A Gear or Talent listing may sit in `draft` with no image, so an owner can
 * save their progress; anything past draft needs one. One rule for assets and
 * services, so the two can't drift apart.
 */
export function assertListingImages(status: string, imageCount: number) {
  if (imageCount > MAX_LISTING_IMAGES) {
    throw new Error(`A maximum of ${MAX_LISTING_IMAGES} images is allowed`);
  }
  if (status !== "draft" && imageCount === 0) {
    throw new Error(PUBLISH_NEEDS_IMAGE);
  }
}

export const PUBLISH_NEEDS_DESCRIPTION = "Add a description before publishing";

/**
 * Like the image: a draft may have no description, anything past draft needs
 * one. Blank (whitespace only) counts as none.
 */
export function assertListingDescription(
  status: string,
  description: string | null | undefined,
) {
  if (status !== "draft" && !description?.trim()) {
    throw new Error(PUBLISH_NEEDS_DESCRIPTION);
  }
}

export const PUBLISH_NEEDS_PRICE =
  "Add a price greater than 0 before publishing";

const OFF_MARKET_STATUSES = new Set([
  "draft",
  "paused",
  "archived",
  "rejected",
]);

/**
 * A draft (or an off-market transition like paused/archived) may be saved
 * unpriced; publishing (any on-market/review status) needs a positive price
 * (app#324).
 */
export function assertListingPrice(
  status: string,
  price: number | null | undefined,
) {
  const amount = Number(price ?? 0);
  if (
    !OFF_MARKET_STATUSES.has(status) &&
    (!Number.isFinite(amount) || amount <= 0)
  ) {
    throw new Error(PUBLISH_NEEDS_PRICE);
  }
}
