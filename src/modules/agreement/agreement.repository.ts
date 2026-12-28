import {
  AgreementEvent,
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

const LIST_SELECT = {
  id: true,
  userId: true,
  role: true,
  kind: true,
  previousAgreementId: true,
  status: true,
  effectiveAt: true,
  expiresAt: true,
  createdAt: true,
  updatedAt: true,
  templateVersion: { select: { id: true, version: true, title: true } },
} satisfies Prisma.AgreementSelect;

export type AgreementWithVersion = Prisma.AgreementGetPayload<{
  include: typeof WITH_VERSION;
}>;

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
    by: { actorId: string | null; reason?: string; contentHash?: string },
  ): Promise<boolean> {
    const { count } = await tx.agreement.updateMany({
      where: { id, status: from },
      data: {
        status: to,
        ...(by.contentHash ? { contentHash: by.contentHash } : {}),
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

  /** Active agreements whose end date has passed. */
  static listLapsed(now: Date, take: number) {
    return prisma.agreement.findMany({
      where: { status: AgreementStatus.active, expiresAt: { lte: now } },
      select: { id: true },
      orderBy: { expiresAt: "asc" },
      take,
    });
  }
}
