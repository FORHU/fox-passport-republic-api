import {
  InvoiceSourceType,
  PaymentStatus,
  Prisma,
  RefundStatus,
} from "@prisma/client";
import { prisma, type AppTransactionClient } from "../../utils/prisma";
import { eventBreakdownLines } from "../payment/event-breakdown-snapshot";
import {
  appliedSwaps,
  invoicedLine,
  paidBesideInvoice,
  swapOfRefundKey,
  withReplacements,
} from "../payment/replaced-lines";

/** Each refund is stored to the cent, so a line's parts can differ by one. */
const ROUNDING = new Prisma.Decimal("0.02");

/** Money that went back, or is on its way. */
const GIVEN: RefundStatus[] = [RefundStatus.pending, RefundStatus.succeeded];

const TOOK_MONEY: PaymentStatus[] = [
  PaymentStatus.paid,
  PaymentStatus.partially_refunded,
  PaymentStatus.refunded,
];

type Row = Prisma.RefundGetPayload<object>;

/** Refunds of one line: a cancellation's name its item, an admin's the line. */
const refundsOfLine = (itemId: string, ids: string[]) => ({
  OR: [
    { invoiceItemId: itemId },
    { assetTransactionId: { in: ids } },
    { serviceTransactionId: { in: ids } },
    { venueTransactionId: { in: ids } },
  ],
});

const sum = (rows: { amount: Prisma.Decimal }[]) =>
  rows.reduce((s, r) => s.add(r.amount), new Prisma.Decimal(0));

/**
 * What the client paid for an Event's invoiced line, moved by the Supplier
 * swaps since, and the ids it has had. Null when it can't be told.
 */
async function paidForLine(
  invoiceItemId: string,
  db: AppTransactionClient,
): Promise<{ paid: Prisma.Decimal; ids: string[] } | null> {
  const item = await db.invoiceItem.findUnique({
    where: { id: invoiceItemId },
    include: {
      invoice: {
        include: { payments: { where: { status: { in: TOOK_MONEY } } } },
      },
    },
  });
  if (!item) return null;
  const query = {
    where: { id: item.sourceId },
    select: { eventId: true },
  } as const;
  const found =
    item.sourceType === InvoiceSourceType.event_asset_transaction
      ? await db.eventAssetTransaction.findUnique(query)
      : item.sourceType === InvoiceSourceType.event_service_transaction
        ? await db.eventServiceTransaction.findUnique(query)
        : item.sourceType === InvoiceSourceType.event_venue_transaction
          ? await db.eventVenueTransaction.findUnique(query)
          : null;
  if (!found) return null;
  const linesOf = { where: { eventId: found.eventId } };
  const lines =
    item.sourceType === InvoiceSourceType.event_asset_transaction
      ? await db.eventAssetTransaction.findMany(linesOf)
      : item.sourceType === InvoiceSourceType.event_service_transaction
        ? await db.eventServiceTransaction.findMany(linesOf)
        : await db.eventVenueTransaction.findMany(linesOf);
  const bookingIds = [
    ...new Set(lines.flatMap((l) => (l.bookingId ? [l.bookingId] : []))),
  ];
  const { swaps } = await paidBesideInvoice(
    found.eventId,
    bookingIds,
    item.invoice.payments[0]?.id ?? "",
    db,
  );
  const ids = [item.sourceId];
  // Oldest swap first, so this follows the line to its last one.
  for (const s of swaps.values()) {
    if (s.from === ids[ids.length - 1]) ids.push(s.to);
  }
  const current = ids[ids.length - 1];
  const line = withReplacements(
    eventBreakdownLines(item.invoice.platformFeeSnapshot),
    swaps,
    lines,
  ).get(current);
  const delta = invoicedLine(
    current,
    swaps,
    (id) => id === item.sourceId,
  )?.delta;
  return {
    paid: line
      ? new Prisma.Decimal(line.lineTotal)
      : item.amount.add(delta ?? 0),
    ids,
  };
}

/**
 * How much of a failed refund can still go back without giving back more than
 * was paid (api#927). A failed refund keeps its amount reserved, so that is all
 * of it, unless the same money has gone back another way since: one an
 * admin recorded by hand before api#939, or one made before failed refunds were
 * counted.
 */
export async function roomLeft(
  refund: Row,
  db: AppTransactionClient = prisma,
): Promise<Prisma.Decimal> {
  let room = refund.amount;
  const upTo = (left: Prisma.Decimal) => {
    // A cent over is only rounding.
    if (left.add(ROUNDING).lt(room)) room = Prisma.Decimal.max(0, left);
  };
  if (refund.paymentId) {
    const payment = await db.payment.findUnique({
      where: { id: refund.paymentId },
      select: { amount: true },
    });
    const others = await db.refund.findMany({
      where: {
        paymentId: refund.paymentId,
        id: { not: refund.id },
        status: { in: GIVEN },
      },
      select: { amount: true },
    });
    if (payment) upTo(payment.amount.sub(sum(others)));
  }

  const ofLine = refund.invoiceItemId ?? (await refundedItem(refund, db));
  const itemId = ofLine ?? (await swappedItem(refund, db));
  const line = itemId ? await paidForLine(itemId, db) : null;
  if (!itemId || !line) return room;
  const others = await db.refund.findMany({
    where: {
      id: { not: refund.id },
      status: { in: GIVEN },
      ...refundsOfLine(itemId, line.ids),
    },
    select: { amount: true },
  });
  // What a cheaper swap gives back is already off what was paid.
  const paid = ofLine ? line.paid : line.paid.add(refund.amount);
  upTo(paid.sub(sum(others)));
  return room;
}

/**
 * What a line about to be given back in part still holds: what the client paid
 * for it, less every refund of it, failed ones too as they are still owed
 * (api#935). Null when it was on no paid invoice of its own.
 */
export async function lineRoom(
  eventId: string,
  lineId: string,
  db: AppTransactionClient,
): Promise<Prisma.Decimal | null> {
  const itemId = await itemOfLine(eventId, lineId, db);
  const line = itemId ? await paidForLine(itemId, db) : null;
  if (!line) return null;
  const refunds = await db.refund.findMany({
    where: refundsOfLine(itemId!, line.ids),
    select: { amount: true },
  });
  return Prisma.Decimal.max(0, line.paid.sub(sum(refunds)));
}

/** Whether all of a failed refund can still be sent. */
export const hasRoomToRetry = async (
  refund: Row,
  db: AppTransactionClient = prisma,
): Promise<boolean> => (await roomLeft(refund, db)).eq(refund.amount);

/** The invoice item behind an admin's refund that names only the line. */
async function refundedItem(
  refund: Row,
  db: AppTransactionClient,
): Promise<string | null> {
  const id =
    refund.assetTransactionId ??
    refund.serviceTransactionId ??
    refund.venueTransactionId;
  if (!id) return null;
  const query = { where: { id }, select: { eventId: true } } as const;
  const line = refund.assetTransactionId
    ? await db.eventAssetTransaction.findUnique(query)
    : refund.serviceTransactionId
      ? await db.eventServiceTransaction.findUnique(query)
      : await db.eventVenueTransaction.findUnique(query);
  return line && itemOfLine(line.eventId, id, db);
}

/** The invoice item behind a cheaper Supplier swap's refund. */
async function swappedItem(
  refund: Row,
  db: AppTransactionClient,
): Promise<string | null> {
  const proposalId = swapOfRefundKey(refund.sendKey);
  if (!proposalId) return null;
  const swap = await db.eventEditProposal.findUnique({
    where: { id: proposalId },
    select: { eventId: true, replacesTransactionId: true },
  });
  if (!swap?.replacesTransactionId) return null;
  return itemOfLine(swap.eventId, swap.replacesTransactionId, db);
}

/** The paid invoice item behind an Event's line, or behind the one it replaced. */
async function itemOfLine(
  eventId: string,
  lineId: string,
  db: AppTransactionClient,
): Promise<string | null> {
  const swaps = await appliedSwaps(eventId, undefined, db);
  const ids = [lineId];
  for (
    let s = swaps.get(ids[0]);
    s && !ids.includes(s.from);
    s = swaps.get(s.from)
  ) {
    ids.push(s.from);
  }
  const item = await db.invoiceItem.findFirst({
    where: {
      sourceId: { in: ids },
      invoice: { payments: { some: { status: { in: TOOK_MONEY } } } },
    },
    select: { id: true },
  });
  return item?.id ?? null;
}
