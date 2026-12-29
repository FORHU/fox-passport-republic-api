import { manilaDay } from "../../utils/manila-day";
import { prisma } from "../../utils/prisma";
import { RESERVING_TRANSACTION_STATUSES } from "./availability.types";
import { blockedDayKeys, findBlockedRanges } from "./foxer-unavailability";
import { dayKeys, findProviderEngagements } from "./provider-schedule";

/**
 * The days a package's Suppliers can't do it (api#815), for its booking
 * calendar: a service Supplier who is booked elsewhere or marked the day off,
 * and a gear item with no unit left. Without these the calendar offers a day
 * and the booking then fails with AVAILABILITY_CONFLICT.
 *
 * What is left out, because booking can still say no to it:
 * - optional lines (a guest can drop one), and lines whose Supplier left;
 * - the travel day either side of a booking in another city, which depends on
 *   where the Citizen's event is;
 * - a line's own length: like the venue days, a day is closed when anything
 *   already touches it.
 */
export async function packageSupplierClosedDays(
  templateId: string,
  window: { from: Date; to: Date },
): Promise<string[]> {
  const [services, assets] = await Promise.all([
    prisma.eventTemplateService.findMany({
      where: {
        templateId,
        isOptional: false,
        supplierWithdrawnAt: null,
        serviceId: { not: null },
      },
      select: { service: { select: { ownerId: true } } },
    }),
    prisma.eventTemplateAsset.findMany({
      where: {
        templateId,
        isOptional: false,
        supplierWithdrawnAt: null,
        assetId: { not: null },
      },
      select: {
        assetId: true,
        quantity: true,
        asset: { select: { quantity: true } },
      },
    }),
  ]);

  const closed = new Set<string>();
  const today = manilaDay(window.from);
  const last = manilaDay(window.to);

  // A Supplier is one person across their services: any engagement of theirs
  // closes the day, and so does a day they marked off.
  const owners = [
    ...new Set(services.flatMap((s) => (s.service ? [s.service.ownerId] : []))),
  ];
  await Promise.all(
    owners.map(async (ownerId) => {
      const span = { start: window.from, end: window.to };
      const [engagements, blocked] = await Promise.all([
        findProviderEngagements(prisma, ownerId, span),
        findBlockedRanges(prisma, ownerId, span.start, span.end),
      ]);
      for (const e of engagements) {
        for (const d of dayKeys(e.start, e.end)) closed.add(d);
      }
      for (const d of blockedDayKeys(blocked, { from: today, to: last })) {
        closed.add(d);
      }
    }),
  );

  // Gear is counted: a day is closed once the units already out, plus the
  // ones this package needs, are more than the owner has.
  await Promise.all(
    assets.map(async (item) => {
      if (!item.assetId || !item.asset) return;
      const [onEvents, direct] = await Promise.all([
        prisma.eventAssetTransaction.findMany({
          where: {
            assetId: item.assetId,
            status: { in: [...RESERVING_TRANSACTION_STATUSES] },
            event: { startAt: { lt: window.to }, endAt: { gt: window.from } },
          },
          select: {
            quantity: true,
            event: { select: { startAt: true, endAt: true } },
          },
        }),
        prisma.assetBooking.findMany({
          where: {
            assetId: item.assetId,
            status: { not: "cancelled" },
            startDate: { lt: window.to },
            endDate: { gt: window.from },
          },
          select: { quantity: true, startDate: true, endDate: true },
        }),
      ]);
      const out = new Map<string, number>();
      const hold = (qty: number, start: Date, end: Date) => {
        for (const d of dayKeys(start, end)) {
          out.set(d, (out.get(d) ?? 0) + qty);
        }
      };
      for (const r of onEvents)
        hold(r.quantity, r.event.startAt, r.event.endAt);
      for (const r of direct) hold(r.quantity, r.startDate, r.endDate);
      for (const [d, qty] of out) {
        if (qty + item.quantity > item.asset.quantity) closed.add(d);
      }
    }),
  );

  return [...closed].filter((d) => d >= today && d <= last).sort();
}
