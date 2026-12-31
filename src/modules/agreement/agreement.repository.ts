import {
  AgreementEvent,
  AgreementDisputeEventType,
  AgreementDisputeStatus,
  AgreementStatus,
  AgreementTemplateVersionStatus,
  Prisma,
  RoleType,
} from "@prisma/client";
import { prisma, type AppTransactionClient } from "../../utils/prisma";

type Tx = AppTransactionClient;

const WITH_VERSION = {
  templateVersion: true,
  signatures: { orderBy: { signedAt: "asc" } },
} satisfies Prisma.AgreementInclude;

const DISPUTE_EVENTS = {
  events: { orderBy: { createdAt: "asc" } },
} satisfies Prisma.AgreementDisputeInclude;

const LIST_SELECT = {
  id: true,
  userId: true,
  role: true,
  kind: true,
  previousAgreementId: true,
  status: true,
  effectiveAt: true,
  expiresAt: true,
  signBy: true,
  createdAt: true,
  updatedAt: true,
  templateVersion: { select: { id: true, version: true, title: true } },
} satisfies Prisma.AgreementSelect;

export type AgreementWithVersion = Prisma.AgreementGetPayload<{
  include: typeof WITH_VERSION;
}>;

/** What sending an agreement fixes. */
export interface SentContent {
  contentHash: string;
  partyName: string;
  signBy: Date;
}

/** Made or sent, but not signed by both sides. */
export const OPEN_STATUSES: AgreementStatus[] = [
  AgreementStatus.draft,
  AgreementStatus.awaiting_acceptance,
  AgreementStatus.awaiting_countersignature,
];

export default class AgreementRepo {
  static transaction<T>(run: (tx: Tx) => Promise<T>): Promise<T> {
    return prisma.$transaction(run);
  }

  // --- Template versions --------------------------------------------------

  static listVersions(role?: RoleType) {
    return prisma.agreementTemplateVersion.findMany({
      where: role ? { template: { role } } : {},
      include: { template: { select: { role: true } } },
      orderBy: [{ template: { role: "asc" } }, { version: "desc" }],
    });
  }

  /** The published version for a role, if there is one. */
  static findPublished(role: RoleType) {
    return prisma.agreementTemplateVersion.findFirst({
      where: {
        template: { role },
        status: AgreementTemplateVersionStatus.published,
      },
    });
  }

  /** The role's template, locked: versions are numbered and published one at a time. */
  static async lockTemplate(tx: Tx, role: RoleType) {
    await tx.agreementTemplate.createMany({
      data: [{ role }],
      skipDuplicates: true,
    });
    const template = await tx.agreementTemplate.findUniqueOrThrow({
      where: { role },
    });
    await tx.$executeRaw`SELECT id FROM agreement_templates WHERE id = ${template.id} FOR UPDATE`;
    return template;
  }

  /** Read after the lock, so a publish can't pass over an edit in progress. */
  static async lockVersion(tx: Tx, id: string) {
    await tx.$executeRaw`SELECT id FROM agreement_template_versions WHERE id = ${id} FOR UPDATE`;
    return tx.agreementTemplateVersion.findUnique({
      where: { id },
      include: { template: { select: { role: true } } },
    });
  }

  static async nextVersionNumber(tx: Tx, templateId: string) {
    const last = await tx.agreementTemplateVersion.aggregate({
      where: { templateId },
      _max: { version: true },
    });
    return (last._max.version ?? 0) + 1;
  }

  static createVersion(
    tx: Tx,
    data: Prisma.AgreementTemplateVersionUncheckedCreateInput,
  ) {
    return tx.agreementTemplateVersion.create({ data });
  }

  static updateVersion(
    tx: Tx,
    id: string,
    data: Prisma.AgreementTemplateVersionUpdateInput,
  ) {
    return tx.agreementTemplateVersion.update({ where: { id }, data });
  }

  static retirePublished(tx: Tx, templateId: string, now: Date) {
    return tx.agreementTemplateVersion.updateMany({
      where: { templateId, status: AgreementTemplateVersionStatus.published },
      data: {
        status: AgreementTemplateVersionStatus.retired,
        retiredAt: now,
      },
    });
  }

  // --- Agreements ---------------------------------------------------------

  static findUser(id: string, tx: Tx = prisma) {
    return tx.user.findUnique({
      where: { id },
      select: { id: true, name: true, deletedAt: true },
    });
  }

  /** Names for the ids an agreement keeps: it has no relation to users. */
  static async findPeople(ids: string[]) {
    const users = await prisma.user.findMany({
      where: { id: { in: [...new Set(ids)] } },
      select: { id: true, name: true, email: true, deletedAt: true },
    });
    return new Map(users.map((u) => [u.id, u]));
  }

  static async list(
    where: Prisma.AgreementWhereInput,
    page: number,
    limit: number,
  ) {
    const [items, total] = await Promise.all([
      prisma.agreement.findMany({
        where,
        select: LIST_SELECT,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.agreement.count({ where }),
    ]);
    return { items, total };
  }

  static findById(id: string, tx: Tx = prisma) {
    return tx.agreement.findUnique({ where: { id }, include: WITH_VERSION });
  }

  static listEvents(agreementId: string): Promise<AgreementEvent[]> {
    return prisma.agreementEvent.findMany({
      where: { agreementId },
      orderBy: { createdAt: "asc" },
    });
  }

  static findDispute(id: string) {
    return prisma.agreementDispute.findUnique({
      where: { id },
      include: DISPUTE_EVENTS,
    });
  }

  static async listDisputes(
    where: Prisma.AgreementDisputeWhereInput,
    page: number,
    limit: number,
  ) {
    const [items, total] = await Promise.all([
      prisma.agreementDispute.findMany({
        where,
        include: DISPUTE_EVENTS,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.agreementDispute.count({ where }),
    ]);
    return { items, total };
  }

  /** Null: an open one for the same thing exists already. */
  static async createDispute(
    data: Pick<
      Prisma.AgreementDisputeUncheckedCreateInput,
      | "agreementId"
      | "foxerId"
      | "category"
      | "bookingId"
      | "openedById"
      | "statement"
    >,
  ) {
    try {
      return await prisma.agreementDispute.create({
        data: {
          ...data,
          events: {
            create: {
              type: AgreementDisputeEventType.opened,
              toStatus: AgreementDisputeStatus.open,
              actorId: data.openedById,
              note: data.statement,
            },
          },
        },
        include: DISPUTE_EVENTS,
      });
    } catch (e: unknown) {
      if (
        e instanceof Prisma.PrismaClientKnownRequestError &&
        e.code === "P2002"
      ) {
        return null;
      }
      throw e;
    }
  }

  /** Whether this Foxer is paid for this booking, of any kind. */
  static async isPaidFor(foxerId: string, bookingId: string) {
    const own = { some: { providerId: foxerId } };
    const found = await Promise.all([
      prisma.booking.count({
        where: {
          id: bookingId,
          OR: [
            { event: { organizerId: foxerId } },
            { assetTransactions: own },
            { serviceTransactions: own },
            { venueTransactions: own },
          ],
        },
      }),
      prisma.assetBooking.count({
        where: { id: bookingId, asset: { ownerId: foxerId } },
      }),
      prisma.serviceBooking.count({
        where: { id: bookingId, service: { ownerId: foxerId } },
      }),
    ]);
    return found.some((n) => n > 0);
  }

  /** Null: it has been decided. */
  static async addDisputeEvidence(id: string, actorId: string, note: string) {
    return prisma.$transaction(async (tx) => {
      const current = await this.lockDispute(tx, id);
      if (current?.status !== AgreementDisputeStatus.open) return null;
      return this.addDisputeEvent(tx, id, {
        type: AgreementDisputeEventType.evidence,
        toStatus: current.status,
        actorId,
        note,
      });
    });
  }

  static async addDisputeAdjustment(
    id: string,
    actorId: string,
    note: string,
    made: { refundId?: string; payoutId?: string; amount: Prisma.Decimal },
  ) {
    return prisma.$transaction(async (tx) => {
      const current = await this.lockDispute(tx, id);
      if (!current) return null;
      return this.addDisputeEvent(tx, id, {
        type: AgreementDisputeEventType.adjustment,
        toStatus: current.status,
        actorId,
        note,
        ...made,
      });
    });
  }

  static findRefundAmount(id: string) {
    return prisma.refund.findUnique({
      where: { id },
      select: { amount: true },
    });
  }

  static findPayoutAmount(id: string, providerId: string) {
    return prisma.payout.findFirst({
      where: { id, providerId },
      select: { payoutAmount: true },
    });
  }

  static async decideDispute(
    id: string,
    status: "resolved" | "dismissed",
    actorId: string,
    decision: string,
  ) {
    return prisma.$transaction(async (tx) => {
      const current = await this.lockDispute(tx, id);
      if (current?.status !== AgreementDisputeStatus.open) return null;
      await tx.agreementDispute.update({
        where: { id },
        data: { status, decision, decidedById: actorId, decidedAt: new Date() },
      });
      return this.addDisputeEvent(tx, id, {
        type: AgreementDisputeEventType.decided,
        fromStatus: AgreementDisputeStatus.open,
        toStatus: status,
        actorId,
        note: decision,
      });
    });
  }

  private static async lockDispute(tx: Tx, id: string) {
    await tx.$executeRaw`SELECT id FROM agreement_disputes WHERE id = ${id} FOR UPDATE`;
    return tx.agreementDispute.findUnique({ where: { id } });
  }

  private static async addDisputeEvent(
    tx: Tx,
    disputeId: string,
    data: Omit<Prisma.AgreementDisputeEventUncheckedCreateInput, "disputeId">,
  ) {
    await tx.agreementDisputeEvent.create({ data: { ...data, disputeId } });
    return tx.agreementDispute.findUniqueOrThrow({
      where: { id: disputeId },
      include: DISPUTE_EVENTS,
    });
  }

  static async create(
    data: Prisma.AgreementUncheckedCreateInput,
    actorId: string,
  ) {
    return prisma.$transaction(async (tx) => {
      const agreement = await tx.agreement.create({ data });
      await tx.agreementEvent.create({
        data: {
          agreementId: agreement.id,
          toStatus: AgreementStatus.draft,
          actorId,
        },
      });
      return agreement;
    });
  }

  /**
   * One countersignature at a time for a person and role. Each also closes
   * that person's other agreements, so two could otherwise wait on each other.
   */
  static async lockPersonRole(tx: Tx, userId: string, role: RoleType) {
    const key = `agreement:${userId}:${role}`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
  }

  /** Keeps a version from being retired while an agreement on it is sent. */
  static async shareVersion(tx: Tx, id: string) {
    await tx.$executeRaw`SELECT id FROM agreement_template_versions WHERE id = ${id} FOR SHARE`;
    return tx.agreementTemplateVersion.findUniqueOrThrow({ where: { id } });
  }

  /** Read after the lock: whoever comes second sees what the first one did. */
  static async lock(tx: Tx, id: string) {
    await tx.$executeRaw`SELECT id FROM agreements WHERE id = ${id} FOR UPDATE`;
    return this.findById(id, tx);
  }

  static sign(tx: Tx, data: Prisma.AgreementSignatureUncheckedCreateInput) {
    return tx.agreementSignature.create({ data });
  }

  /**
   * Moves an agreement from one state to the next and records it. False when
   * it was no longer in `from`, so of two at once only one wins.
   */
  static async move(
    tx: Tx,
    id: string,
    from: AgreementStatus,
    to: AgreementStatus,
    by: { actorId: string | null; reason?: string; sent?: SentContent },
  ): Promise<boolean> {
    const { count } = await tx.agreement.updateMany({
      where: { id, status: from },
      data: {
        status: to,
        ...by.sent,
      },
    });
    if (count === 0) return false;
    await tx.agreementEvent.create({
      data: {
        agreementId: id,
        fromStatus: from,
        toStatus: to,
        actorId: by.actorId,
        reason: by.reason,
      },
    });
    return true;
  }

  static findActive(tx: Tx, userId: string, role: RoleType) {
    return tx.agreement.findFirst({
      where: { userId, role, status: AgreementStatus.active },
    });
  }

  static listOtherOpen(
    tx: Tx,
    { id, userId, role }: { id: string; userId: string; role: RoleType },
  ) {
    return tx.agreement.findMany({
      where: { id: { not: id }, userId, role, status: { in: OPEN_STATUSES } },
      select: { id: true },
      orderBy: { id: "asc" },
    });
  }

  /** Past their end date, or not signed by both sides in time. */
  static listDue(now: Date) {
    return prisma.agreement.findMany({
      where: {
        OR: [
          {
            status: { in: [AgreementStatus.active, ...OPEN_STATUSES] },
            expiresAt: { lte: now },
          },
          { status: { in: OPEN_STATUSES }, signBy: { lte: now } },
        ],
      },
      select: {
        id: true,
        userId: true,
        status: true,
        expiresAt: true,
        signBy: true,
      },
    });
  }
}
