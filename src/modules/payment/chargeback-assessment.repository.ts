import { AgreementStatus, type Prisma } from "@prisma/client";
import { prisma } from "../../utils/prisma";

/** Both sides signed it, whatever became of it later. */
const SIGNED: AgreementStatus[] = [
  AgreementStatus.active,
  AgreementStatus.expired,
  AgreementStatus.terminated,
  AgreementStatus.superseded,
];
const provider = { select: { providerId: true } } as const;

export default class ChargebackAssessmentRepo {
  static list(disputeId: string) {
    return prisma.chargebackAssessment.findMany({
      where: { disputeId },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    });
  }

  static create(data: Prisma.ChargebackAssessmentUncheckedCreateInput) {
    return prisma.chargebackAssessment.create({ data });
  }

  /** Who made the disputed payment, and who is paid from it. */
  static async parties(disputeId: string) {
    const dispute = await prisma.paymentDispute.findUnique({
      where: { id: disputeId },
      select: {
        payerId: true,
        payment: {
          select: {
            invoice: {
              select: { payerId: true, items: { select: { sourceId: true } } },
            },
            assetBooking: {
              select: { userId: true, asset: { select: { ownerId: true } } },
            },
            serviceBooking: {
              select: { userId: true, service: { select: { ownerId: true } } },
            },
          },
        },
      },
    });
    if (!dispute) return null;
    const { invoice, assetBooking, serviceBooking } = dispute.payment ?? {};
    const sources = { in: invoice?.items.map((i) => i.sourceId) ?? [] };
    // An invoice names single lines, or a booking, which pays for all of its own.
    const paidLines = { OR: [{ id: sources }, { bookingId: sources }] };
    const events = await prisma.event.findMany({
      where: {
        OR: [
          { bookings: { some: { id: sources } } },
          { venueTransactions: { some: { id: sources } } },
          { assetTransactions: { some: { id: sources } } },
          { serviceTransactions: { some: { id: sources } } },
        ],
      },
      select: {
        organizerId: true,
        venueTransactions: { where: paidLines, ...provider },
        assetTransactions: { where: paidLines, ...provider },
        serviceTransactions: { where: paidLines, ...provider },
      },
    });
    const payers = [
      dispute.payerId,
      invoice?.payerId,
      assetBooking?.userId,
      serviceBooking?.userId,
    ].filter((id): id is string => !!id);
    const payees = [
      assetBooking?.asset.ownerId,
      serviceBooking?.service.ownerId,
      ...events.flatMap((e) => [
        e.organizerId,
        ...[
          ...e.venueTransactions,
          ...e.assetTransactions,
          ...e.serviceTransactions,
        ].map((l) => l.providerId),
      ]),
    ].filter((id): id is string => !!id);
    return { payers, payees: [...new Set(payees)] };
  }

  /** People who can be named, with the agreements each of them signed. */
  static async providers(ids: string[]) {
    const [users, agreements] = await Promise.all([
      prisma.user.findMany({
        where: { id: { in: ids } },
        select: { id: true, name: true },
      }),
      prisma.agreement.findMany({
        where: { userId: { in: ids }, status: { in: SIGNED } },
        select: { id: true, userId: true, role: true, effectiveAt: true },
        orderBy: { effectiveAt: "desc" },
      }),
    ]);
    return ids.map((id) => ({
      id,
      name: users.find((u) => u.id === id)?.name ?? null,
      agreements: agreements
        .filter((a) => a.userId === id)
        .map(({ userId: _, ...agreement }) => agreement),
    }));
  }

  static async signedBy(agreementId: string, userId: string) {
    const found = await prisma.agreement.count({
      where: { id: agreementId, userId, status: { in: SIGNED } },
    });
    return found > 0;
  }
}
