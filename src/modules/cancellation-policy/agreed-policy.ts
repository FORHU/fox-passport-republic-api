import { Prisma } from "@prisma/client";
import { prisma } from "../../utils/prisma";
import type { AppTransactionClient } from "../../utils/prisma";

/**
 * api#710: the cancellation policy a customer agreed to, kept with what they
 * paid for. A Foxer switching their listing to another policy, or a policy's
 * rules being edited, must not change the refund on a booking already made.
 *
 * `{ name: null, rules: [] }` means there was no policy when the terms became
 * binding: a full refund before the start (DEC-001). A row with no snapshot
 * at all was paid for before this existed. What was agreed then was never
 * recorded, so it still reads the listing's current policy, as it always did.
 */
export interface PolicySnapshot {
  name: string | null;
  rules: { hoursBeforeEvent: number; refundPercent: number }[];
}

const policySelect = {
  select: {
    name: true,
    rules: { select: { hoursBeforeEvent: true, refundPercent: true } },
  },
} as const;

type PolicyRow =
  | {
      name: string;
      rules: { hoursBeforeEvent: number; refundPercent: number }[];
    }
  | null
  | undefined;

const snapshotOf = (policy: PolicyRow): Prisma.InputJsonValue =>
  (policy
    ? {
        name: policy.name,
        rules: policy.rules.map((r) => ({
          hoursBeforeEvent: r.hoursBeforeEvent,
          refundPercent: r.refundPercent,
        })),
      }
    : { name: null, rules: [] }) as unknown as Prisma.InputJsonValue;

/** The snapshot when there is one, else the live policy (older rows). */
export function agreedPolicy<T>(
  snapshot: Prisma.JsonValue | null | undefined,
  live: T,
): PolicySnapshot | T {
  return snapshot && typeof snapshot === "object" && !Array.isArray(snapshot)
    ? (snapshot as unknown as PolicySnapshot)
    : live;
}

const unstamped = { cancellationPolicySnapshot: { equals: Prisma.DbNull } };

/**
 * Stamps every line of an event that has no snapshot yet with its listing's
 * policy. A line already stamped keeps what was agreed.
 */
export async function stampEventLinePolicies(
  eventId: string,
  db: AppTransactionClient = prisma,
) {
  const where = { eventId, ...unstamped };
  const [venues, assets, services] = await Promise.all([
    db.eventVenueTransaction.findMany({
      where,
      select: {
        id: true,
        venue: { select: { cancellationPolicy: policySelect } },
      },
    }),
    db.eventAssetTransaction.findMany({
      where,
      select: {
        id: true,
        asset: { select: { cancellationPolicy: policySelect } },
      },
    }),
    db.eventServiceTransaction.findMany({
      where,
      select: {
        id: true,
        service: { select: { cancellationPolicy: policySelect } },
      },
    }),
  ]);
  // Gear, services, venues: the order every change locks them in (api#930).
  for (const l of assets) {
    await db.eventAssetTransaction.update({
      where: { id: l.id },
      data: {
        cancellationPolicySnapshot: snapshotOf(l.asset.cancellationPolicy),
      },
    });
  }
  for (const l of services) {
    await db.eventServiceTransaction.update({
      where: { id: l.id },
      data: {
        cancellationPolicySnapshot: snapshotOf(l.service.cancellationPolicy),
      },
    });
  }
  for (const l of venues) {
    await db.eventVenueTransaction.update({
      where: { id: l.id },
      data: {
        cancellationPolicySnapshot: snapshotOf(l.venue.cancellationPolicy),
      },
    });
  }
}

/**
 * Stamps an event booking, and its event's lines, when the customer starts
 * paying: the moment the terms they were shown become binding. The booking's
 * policy is found the way a cancellation finds it: the package's, else the
 * first venue's, else the first service's. A retry keeps the first stamp.
 */
export async function stampAgreedPolicies(
  bookingId: string,
  db: AppTransactionClient = prisma,
  pendingOnly = false,
) {
  const booking = await db.booking.findUnique({
    where: { id: bookingId },
    select: {
      eventId: true,
      status: true,
      cancellationPolicySnapshot: true,
      event: {
        select: {
          template: { select: { cancellationPolicy: policySelect } },
          venueTransactions: {
            take: 1,
            select: { venue: { select: { cancellationPolicy: policySelect } } },
          },
          serviceTransactions: {
            take: 1,
            select: {
              service: { select: { cancellationPolicy: policySelect } },
            },
          },
        },
      },
    },
  });
  if (!booking) return;
  let stamped = false;
  if (
    booking.cancellationPolicySnapshot === null &&
    (!pendingOnly || booking.status === "pending")
  ) {
    const ev = booking.event;
    const updated = await db.booking.updateMany({
      where: {
        id: bookingId,
        cancellationPolicySnapshot: { equals: Prisma.DbNull },
        ...(pendingOnly ? { status: "pending" } : {}),
      },
      data: {
        cancellationPolicySnapshot: snapshotOf(
          ev?.template?.cancellationPolicy ??
            ev?.venueTransactions[0]?.venue?.cancellationPolicy ??
            ev?.serviceTransactions[0]?.service?.cancellationPolicy,
        ),
      },
    });
    stamped = updated.count > 0;
  }
  if (!pendingOnly || stamped) {
    await stampEventLinePolicies(booking.eventId, db);
  }
  return stamped;
}

/** The event booking policy at read time, without changing the booking. */
export async function eventPolicySnapshot(
  bookingId: string,
  db: AppTransactionClient = prisma,
) {
  const booking = await db.booking.findUnique({
    where: { id: bookingId },
    select: {
      cancellationPolicySnapshot: true,
      event: {
        select: {
          template: { select: { cancellationPolicy: policySelect } },
          venueTransactions: {
            take: 1,
            select: { venue: { select: { cancellationPolicy: policySelect } } },
          },
          serviceTransactions: {
            take: 1,
            select: {
              service: { select: { cancellationPolicy: policySelect } },
            },
          },
        },
      },
    },
  });
  if (!booking) return null;
  if (booking.cancellationPolicySnapshot !== null) {
    return booking.cancellationPolicySnapshot;
  }
  const ev = booking.event;
  return snapshotOf(
    ev?.template?.cancellationPolicy ??
      ev?.venueTransactions[0]?.venue?.cancellationPolicy ??
      ev?.serviceTransactions[0]?.service?.cancellationPolicy,
  );
}

/** Snapshot for a new Gear or Service booking, from its listing's policy. */
export async function itemPolicySnapshot(
  kind: "asset" | "service",
  itemId: string,
  db: AppTransactionClient = prisma,
): Promise<Prisma.InputJsonValue> {
  const row =
    kind === "asset"
      ? await db.asset.findUnique({
          where: { id: itemId },
          select: { cancellationPolicy: policySelect },
        })
      : await db.service.findUnique({
          where: { id: itemId },
          select: { cancellationPolicy: policySelect },
        });
  return snapshotOf(row?.cancellationPolicy);
}
