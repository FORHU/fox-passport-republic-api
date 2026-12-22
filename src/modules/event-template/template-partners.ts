import { MatchRequestStatus } from "@prisma/client";
import { prisma, type AppTransactionClient } from "../../utils/prisma";

/** A package line's kind: what it holds. */
export type LineKind = "asset" | "service" | "venue";

/** A Supplier's answer that means they agreed: accepted, or since booked. */
export const ACCEPTED_MATCH: MatchRequestStatus[] = [
  MatchRequestStatus.accepted,
  MatchRequestStatus.secured,
];

/**
 * Whether a package line's Supplier agreed to it. Every line added to a
 * package is `matched` (a request, api#459), so `matched` alone no longer
 * means yes: it takes an accepted (or since booked) answer. Booking reads
 * this to book a Supplier directly (ADR 0010).
 */
export const hasAgreed = (line: {
  matched: boolean;
  matchRequestStatus: MatchRequestStatus;
}): boolean => line.matched && ACCEPTED_MATCH.includes(line.matchRequestStatus);

/** Only an explicit package departure is a withdrawal. A decline or expiry is retryable. */
export const hasWithdrawn = (line: {
  supplierWithdrawnAt?: Date | string | null;
}): boolean => line.supplierWithdrawnAt != null;

/** The code a booking is refused with when a Supplier left its package. */
export const PACKAGE_SUPPLIER_LEFT = "PACKAGE_SUPPLIER_LEFT";

/**
 * How many of these package lines a Supplier has since left, read inside a
 * booking's transaction and held (FOR SHARE) until it ends. A Supplier
 * leaving at the same moment then either waits for the booking, which counts
 * among what they still owe, or has left first and the booking sees it.
 *
 * Every line is held, not only those already left (api#875): a line whose
 * Supplier is still in is the one they could leave before the booking is
 * saved. Held in id order, so two holders can't wait on each other.
 */
export async function countWithdrawnLocked(
  tx: AppTransactionClient,
  ids: { assets: string[]; services: string[]; venues: string[] },
): Promise<number> {
  type Line = { supplierWithdrawnAt: Date | null };
  const lines: Line[] = [];
  if (ids.assets.length) {
    lines.push(
      ...(await tx.$queryRaw<
        Line[]
      >`SELECT "supplierWithdrawnAt" FROM "event_template_assets" WHERE id = ANY(${ids.assets}) ORDER BY id FOR SHARE`),
    );
  }
  if (ids.services.length) {
    lines.push(
      ...(await tx.$queryRaw<
        Line[]
      >`SELECT "supplierWithdrawnAt" FROM "event_template_services" WHERE id = ANY(${ids.services}) ORDER BY id FOR SHARE`),
    );
  }
  if (ids.venues.length) {
    lines.push(
      ...(await tx.$queryRaw<
        Line[]
      >`SELECT "supplierWithdrawnAt" FROM "event_template_venues" WHERE id = ANY(${ids.venues}) ORDER BY id FOR SHARE`),
    );
  }
  return lines.filter(hasWithdrawn).length;
}

/**
 * Of `itemIds`, the listings whose Supplier accepted one of this Event
 * Foxer's requests on any of their packages. Those Suppliers already agreed
 * to work with them, so they count as partners: a replacement needs no
 * confirm (2026-11-20), and adding them to a package needs no request
 * (api#459).
 */
export async function acceptedMatchListings(
  hostId: string,
  kind: LineKind,
  itemIds: string[],
): Promise<Set<string>> {
  if (itemIds.length === 0) return new Set();
  const where = {
    template: { ownerId: hostId },
    matched: true,
    matchRequestStatus: { in: ACCEPTED_MATCH },
  };
  if (kind === "asset") {
    const rows = await prisma.eventTemplateAsset.findMany({
      where: { ...where, assetId: { in: itemIds } },
      select: { assetId: true },
    });
    return new Set(rows.map((r) => r.assetId!));
  }
  if (kind === "service") {
    const rows = await prisma.eventTemplateService.findMany({
      where: { ...where, serviceId: { in: itemIds } },
      select: { serviceId: true },
    });
    return new Set(rows.map((r) => r.serviceId!));
  }
  const rows = await prisma.eventTemplateVenue.findMany({
    where: { ...where, venueId: { in: itemIds } },
    select: { venueId: true },
  });
  return new Set(rows.map((r) => r.venueId!));
}

/**
 * Of `venueIds`, the venues whose Mayor approved this Event Foxer's
 * affiliation with `template:attach`: partners too, so their line is kept
 * without asking again (ADR 0010).
 */
export async function approvedVenuePartners(
  hostId: string,
  venueIds: string[],
): Promise<Set<string>> {
  if (venueIds.length === 0) return new Set();
  const rows = await prisma.venueEventFoxerAffiliation.findMany({
    where: {
      eventFoxerId: hostId,
      venueId: { in: venueIds },
      status: "approved",
      permissions: { has: "template:attach" },
    },
    select: { venueId: true },
  });
  return new Set(rows.map((r) => r.venueId));
}
