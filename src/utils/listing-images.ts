/** The most images a Gear or Talent listing may carry. */
export const MAX_LISTING_IMAGES = 5;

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

/**
 * A draft may be saved unpriced (0 or omitted); anything past draft needs a
 * positive price (app#324).
 */
export function assertListingPrice(
  status: string,
  price: number | null | undefined,
) {
  const amount = Number(price ?? 0);
  if (status !== "draft" && (!Number.isFinite(amount) || amount <= 0)) {
    throw new Error(PUBLISH_NEEDS_PRICE);
  }
}
