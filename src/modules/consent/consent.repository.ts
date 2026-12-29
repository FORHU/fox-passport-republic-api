import { ConsentContext, ConsentDocumentStatus, Prisma } from "@prisma/client";
import { prisma, type AppTransactionClient } from "../../utils/prisma";

export interface DraftDocumentInput {
  type: "terms" | "privacy";
  version: string;
  canonicalMarkdown: string;
  sha256: string;
  publicUrl: string;
  contexts: ConsentContext[];
  createdById: string;
}

export interface RecordInput {
  userId: string;
  documentVersionId?: string;
  documentType: string;
  documentVersion: string;
  documentSha256: string;
  documentStatusSnapshot?: ConsentDocumentStatus;
  action: "accepted" | "withdrawn";
  context: ConsentContext;
  subjectType?: string;
  subjectId?: string;
  subjectSha256?: string;
  idempotencyKey: string;
}

export interface OptionalEventInput {
  userId: string;
  purpose: "marketing";
  action: "opted_in" | "withdrawn";
  context: ConsentContext;
  idempotencyKey: string;
}

const VERSION_SELECT = {
  id: true,
  type: true,
  version: true,
  status: true,
  canonicalMarkdown: true,
  sha256: true,
  publicUrl: true,
  contexts: true,
  createdAt: true,
} satisfies Prisma.ConsentDocumentVersionSelect;

export default class ConsentRepo {
  static createDraft(input: DraftDocumentInput) {
    return prisma.consentDocumentVersion.create({
      data: { ...input, status: ConsentDocumentStatus.draft },
      select: VERSION_SELECT,
    });
  }

  static findCurrent(context: ConsentContext) {
    return prisma.consentDocumentVersion
      .findMany({
        where: {
          status: {
            in: [ConsentDocumentStatus.draft, ConsentDocumentStatus.approved],
          },
          contexts: { has: context },
        },
        orderBy: [{ type: "asc" }, { createdAt: "desc" }],
        select: VERSION_SELECT,
      })
      .then((documents) => {
        const byType = new Map<string, (typeof documents)[number]>();
        for (const document of documents) {
          const current = byType.get(document.type);
          if (
            !current ||
            (current.status !== ConsentDocumentStatus.approved &&
              document.status === ConsentDocumentStatus.approved)
          ) {
            byType.set(document.type, document);
          }
        }
        return [...byType.values()];
      });
  }

  static findVersion(type: "terms" | "privacy", version: string) {
    return prisma.consentDocumentVersion.findUnique({
      where: { type_version: { type, version } },
      select: VERSION_SELECT,
    });
  }

  static async createRecordsIdempotent(
    inputs: RecordInput[],
    db: AppTransactionClient = prisma,
  ) {
    await db.consentRecord.createMany({ data: inputs, skipDuplicates: true });
    const keys = inputs.map((input) => input.idempotencyKey);
    return db.consentRecord.findMany({
      where: { userId: inputs[0].userId, idempotencyKey: { in: keys } },
    });
  }

  static listForUser(userId: string) {
    return prisma.consentRecord.findMany({
      where: { userId },
      orderBy: [{ acceptedAt: "desc" }, { id: "desc" }],
      take: 200,
    });
  }

  static findOptionalByIdempotency(userId: string, idempotencyKey: string) {
    return prisma.optionalConsentEvent.findUnique({
      where: { userId_idempotencyKey: { userId, idempotencyKey } },
    });
  }

  static createOptionalEvent(input: OptionalEventInput) {
    return prisma.optionalConsentEvent.create({ data: input });
  }

  static listOptionalForUser(userId: string) {
    return prisma.optionalConsentEvent.findMany({
      where: { userId },
      orderBy: [{ recordedAt: "desc" }, { id: "desc" }],
      take: 200,
    });
  }
}
