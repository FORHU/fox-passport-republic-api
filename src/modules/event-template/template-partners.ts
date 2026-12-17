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

/**
 * A Supplier's answer that closed a line without them in it: they left or
 * turned it down (`declined`), or never answered (`expired`). No booking made
 * from then on may commit them to it (D5, DEC-006).
 */
export const WITHDRAWN_MATCH: MatchRequestStatus[] = [
  MatchRequestStatus.declined,
  MatchRequestStatus.expired,
];

export const hasWithdrawn = (line: {
  matchRequestStatus: MatchRequestStatus;
}): boolean => WITHDRAWN_MATCH.includes(line.matchRequestStatus);

/** The code a booking is refused with when a Supplier left its package. */
export const PACKAGE_SUPPLIER_LEFT = "PACKAGE_SUPPLIER_LEFT";

/**
 * How many of these package lines a Supplier has since left, read inside a
 * booking's transaction and held (FOR SHARE) until it ends. A Supplier
 * leaving at the same moment then either waits for the booking, which counts
 * among what they still owe, or has left first and the booking sees it.
 */
export async function countWithdrawnLocked(
  tx: AppTransactionClient,
  ids: { assets: string[]; services: string[]; venues: string[] },
): Promise<number> {
  const withdrawn = WITHDRAWN_MATCH as string[];
  const read = async (rows: Promise<{ status: string }[]>) =>
    (await rows).filter((r) => withdrawn.includes(r.status)).length;
  return (
    (ids.assets.length
      ? await read(
          tx.$queryRaw`SELECT "matchRequestStatus"::text AS status FROM "event_template_assets" WHERE id = ANY(${ids.assets}) FOR SHARE`,
        )
      : 0) +
    (ids.services.length
      ? await read(
          tx.$queryRaw`SELECT "matchRequestStatus"::text AS status FROM "event_template_services" WHERE id = ANY(${ids.services}) FOR SHARE`,
        )
      : 0) +
    (ids.venues.length
      ? await read(
          tx.$queryRaw`SELECT "matchRequestStatus"::text AS status FROM "event_template_venues" WHERE id = ANY(${ids.venues}) FOR SHARE`,
        )
      : 0)
  );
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
