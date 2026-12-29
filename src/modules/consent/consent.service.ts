import { createHash } from "node:crypto";
import { ConsentContext, ConsentDocumentStatus, Prisma } from "@prisma/client";
import ConsentRepo, {
  type OptionalEventInput,
  type RecordInput,
} from "./consent.repository";
import { AppError, badRequest, notFound } from "../../utils/errors";
import { prisma } from "../../utils/prisma";
import { bookingCache } from "../../utils/cache-namespaces";
import {
  eventPolicySnapshot,
  itemPolicySnapshot,
  stampAgreedPolicies,
} from "../cancellation-policy/agreed-policy";
import { recordAuditOrRefuse, type AuditActor } from "../audit/audit.service";

export type ConsentDocumentType = "terms" | "privacy";
export type BookingKind = "event" | "asset" | "service";

export interface DocumentAcceptance {
  type: ConsentDocumentType | "cancellation_policy";
  version: string;
  sha256: string;
  accepted: true;
  idempotencyKey: string;
  booking?: { kind: BookingKind; id: string };
}

const normalizeMarkdown = (value: string) => value.replace(/\r\n?/g, "\n");
const sha256 = (value: string) =>
  createHash("sha256").update(value, "utf8").digest("hex");
const canonicalJson = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return (
      "{" +
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, child]) => JSON.stringify(key) + ":" + canonicalJson(child))
        .join(",") +
      "}"
    );
  }
  return JSON.stringify(value) ?? "null";
};
const jsonHash = (value: Prisma.JsonValue | Prisma.InputJsonValue) =>
  sha256(canonicalJson(value));

function assertSafeText(value: string, label: string) {
  if (value.includes("\0") || /\p{Cs}/u.test(value)) {
    throw badRequest(`${label} contains characters that can't be stored.`);
  }
}

function asSnapshot(value: Prisma.JsonValue | Prisma.InputJsonValue | null) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new AppError(
      "The booking's cancellation policy isn't available yet.",
      409,
      "CANCELLATION_POLICY_UNAVAILABLE",
    );
  }
  return value;
}

async function policyForBooking(
  userId: string,
  booking: { kind: BookingKind; id: string },
) {
  return prisma.$transaction(async (tx) => {
    if (booking.kind === "event") {
      const own = await tx.booking.findFirst({
        where: { id: booking.id, userId },
        select: { id: true, cancellationPolicySnapshot: true },
      });
      if (!own) throw notFound("Booking");
      const snapshot =
        own.cancellationPolicySnapshot ??
        (await eventPolicySnapshot(own.id, tx));
      return asSnapshot(snapshot ?? null);
    }

    if (booking.kind === "asset") {
      const own = await tx.assetBooking.findFirst({
        where: { id: booking.id, userId },
        select: { id: true, assetId: true, cancellationPolicySnapshot: true },
      });
      if (!own) throw notFound("Booking");
      const snapshot =
        own.cancellationPolicySnapshot ??
        (await itemPolicySnapshot("asset", own.assetId, tx));
      return asSnapshot(snapshot as Prisma.JsonValue);
    }

    const own = await tx.serviceBooking.findFirst({
      where: { id: booking.id, userId },
      select: { id: true, serviceId: true, cancellationPolicySnapshot: true },
    });
    if (!own) throw notFound("Booking");
    const snapshot =
      own.cancellationPolicySnapshot ??
      (await itemPolicySnapshot("service", own.serviceId, tx));
    return asSnapshot(snapshot as Prisma.JsonValue);
  });
}

async function acceptCancellationPolicy(
  userId: string,
  booking: { kind: BookingKind; id: string },
  expectedVersion: string,
  expectedHash: string,
) {
  const result = await prisma.$transaction(async (tx) => {
    if (booking.kind === "event") {
      const own = await tx.booking.findFirst({
        where: { id: booking.id, userId },
        select: { id: true, status: true, cancellationPolicySnapshot: true },
      });
      if (!own) throw notFound("Booking");
      const snapshot =
        own.cancellationPolicySnapshot ??
        (await eventPolicySnapshot(own.id, tx));
      const hash = jsonHash(snapshot as Prisma.JsonValue);
      if (hash !== expectedHash || hash !== expectedVersion) {
        throw outdatedCancellationPolicy();
      }
      const stamped =
        own.status === "pending" && own.cancellationPolicySnapshot === null
          ? await stampAgreedPolicies(own.id, tx, true)
          : false;
      return { snapshot, stamped };
    }

    const isAsset = booking.kind === "asset";
    const own = isAsset
      ? await tx.assetBooking.findFirst({
          where: { id: booking.id, userId },
          select: {
            id: true,
            assetId: true,
            status: true,
            cancellationPolicySnapshot: true,
          },
        })
      : await tx.serviceBooking.findFirst({
          where: { id: booking.id, userId },
          select: {
            id: true,
            serviceId: true,
            status: true,
            cancellationPolicySnapshot: true,
          },
        });
    if (!own) throw notFound("Booking");
    const itemId = "assetId" in own ? own.assetId : own.serviceId;
    const snapshot =
      own.cancellationPolicySnapshot ??
      (await itemPolicySnapshot(isAsset ? "asset" : "service", itemId, tx));
    const hash = jsonHash(snapshot as Prisma.JsonValue);
    if (hash !== expectedHash || hash !== expectedVersion) {
      throw outdatedCancellationPolicy();
    }

    let stamped = false;
    if (own.status === "pending" && own.cancellationPolicySnapshot === null) {
      const where = {
        id: own.id,
        userId,
        status: "pending" as const,
        cancellationPolicySnapshot: { equals: Prisma.DbNull },
      };
      const updated = isAsset
        ? await tx.assetBooking.updateMany({
            where,
            data: { cancellationPolicySnapshot: snapshot },
          })
        : await tx.serviceBooking.updateMany({
            where,
            data: { cancellationPolicySnapshot: snapshot },
          });
      stamped = updated.count > 0;
    }
    return { snapshot, stamped };
  });
  if (result.stamped) await bookingCache.invalidateAll();
  return result.snapshot;
}

function outdatedCancellationPolicy() {
  return new AppError(
    "The cancellation policy changed. Reload it and accept the current policy.",
    409,
    "CONSENT_OUTDATED",
  );
}

function sameRecord(
  old: {
    documentType: string;
    documentVersion: string;
    documentSha256: string;
    action: string;
    context: ConsentContext;
    subjectType: string | null;
    subjectId: string | null;
  },
  next: RecordInput,
) {
  return (
    old.documentType === next.documentType &&
    old.documentVersion === next.documentVersion &&
    old.documentSha256 === next.documentSha256 &&
    old.action === next.action &&
    old.context === next.context &&
    old.subjectType === (next.subjectType ?? null) &&
    old.subjectId === (next.subjectId ?? null)
  );
}

export default class ConsentSvc {
  // Required-action endpoints remain unguarded until the owner sets the exact
  // rollout scope. Consent records collected while drafts are live are not
  // authoritative legal proof.
  static readonly enforcementEnabled = false;

  static listCurrent(context: ConsentContext) {
    return ConsentRepo.findCurrent(context);
  }

  static async getDocument(type: ConsentDocumentType, version: string) {
    const doc = await ConsentRepo.findVersion(type, version);
    if (!doc || doc.status === ConsentDocumentStatus.retired) {
      throw notFound("Consent document");
    }
    return doc;
  }

  static async getCancellationPolicy(
    userId: string,
    booking: { kind: BookingKind; id: string },
  ) {
    const snapshot = await policyForBooking(userId, booking);
    const hash = jsonHash(snapshot as Prisma.JsonValue);
    return {
      booking,
      type: "cancellation_policy" as const,
      version: hash,
      sha256: hash,
      snapshot,
    };
  }

  static async createDraft(
    input: {
      type: ConsentDocumentType;
      version: string;
      canonicalMarkdown: string;
      publicUrl: string;
      contexts: ConsentContext[];
    },
    actor: AuditActor,
  ) {
    const canonicalMarkdown = normalizeMarkdown(input.canonicalMarkdown);
    assertSafeText(canonicalMarkdown, "Document text");
    const url = input.publicUrl;
    if (!url.startsWith("/") && !/^https:\/\//i.test(url)) {
      throw badRequest("Document URL must be a relative path or HTTPS URL.");
    }
    const created = await ConsentRepo.createDraft({
      ...input,
      canonicalMarkdown,
      sha256: sha256(canonicalMarkdown),
      createdById: actor.userId,
    });
    await recordAuditOrRefuse({
      actorId: actor.userId,
      actorEmail: actor.email,
      action: "consent.document.draft.create",
      targetId: created.id,
      outcome: "allowed",
      metadata: {
        type: created.type,
        version: created.version,
        sha256: created.sha256,
      },
    });
    return created;
  }

  static async accept(
    userId: string,
    context: ConsentContext,
    acceptances: DocumentAcceptance[],
  ) {
    const prepared: RecordInput[] = [];
    for (const acceptance of acceptances) {
      if (!/^[a-f0-9]{64}$/.test(acceptance.sha256)) {
        throw badRequest("A document SHA-256 hash is required.");
      }
      if (!/^[A-Za-z0-9._:-]{8,100}$/.test(acceptance.idempotencyKey)) {
        throw badRequest("A valid idempotency key is required.");
      }

      let record: RecordInput;
      if (acceptance.type === "cancellation_policy") {
        if (context !== ConsentContext.checkout || !acceptance.booking) {
          throw badRequest(
            "Cancellation policy acceptance must include a booking during checkout.",
          );
        }
        const snapshot = await acceptCancellationPolicy(
          userId,
          acceptance.booking,
          acceptance.version,
          acceptance.sha256,
        );
        const snapshotHash = jsonHash(snapshot as Prisma.JsonValue);
        if (
          acceptance.sha256 !== snapshotHash ||
          acceptance.version !== snapshotHash
        ) {
          throw new AppError(
            "The cancellation policy changed. Reload it and accept the current policy.",
            409,
            "CONSENT_OUTDATED",
          );
        }
        record = {
          userId,
          documentType: acceptance.type,
          documentVersion: snapshotHash,
          documentSha256: snapshotHash,
          action: "accepted",
          context,
          subjectType: acceptance.booking.kind,
          subjectId: acceptance.booking.id,
          subjectSha256: snapshotHash,
          idempotencyKey: acceptance.idempotencyKey,
        };
      } else {
        const document = await ConsentRepo.findVersion(
          acceptance.type,
          acceptance.version,
        );
        if (!document || document.status === ConsentDocumentStatus.retired) {
          throw new AppError(
            "This document version is no longer current. Reload the current document.",
            409,
            "CONSENT_OUTDATED",
          );
        }
        const current = (await ConsentRepo.findCurrent(context)).find(
          (candidate) => candidate.type === acceptance.type,
        );
        if (!current || current.id !== document.id) {
          throw new AppError(
            "This document version is no longer current. Reload the current document.",
            409,
            "CONSENT_OUTDATED",
          );
        }
        if (
          document.sha256 !== acceptance.sha256 ||
          !document.contexts.includes(context)
        ) {
          throw new AppError(
            "This document version or hash is out of date. Reload the current document.",
            409,
            "CONSENT_OUTDATED",
          );
        }
        record = {
          userId,
          documentVersionId: document.id,
          documentType: document.type,
          documentVersion: document.version,
          documentSha256: document.sha256,
          documentStatusSnapshot: document.status,
          action: "accepted",
          context,
          idempotencyKey: acceptance.idempotencyKey,
        };
      }

      prepared.push(record);
    }

    if (
      new Set(prepared.map((r) => r.idempotencyKey)).size !== prepared.length
    ) {
      throw badRequest("Each acceptance needs a different idempotency key.");
    }

    const results = await prisma.$transaction(async (tx) => {
      const saved = await ConsentRepo.createRecordsIdempotent(prepared, tx);
      const byKey = new Map(
        saved.map((record) => [record.idempotencyKey, record]),
      );
      return prepared.map((record) => {
        const prior = byKey.get(record.idempotencyKey);
        if (!prior) {
          throw new AppError(
            "The consent evidence could not be saved.",
            503,
            "CONSENT_STORAGE_UNAVAILABLE",
          );
        }
        if (!sameRecord(prior, record)) {
          throw new AppError(
            "This idempotency key was already used for different consent.",
            409,
            "IDEMPOTENCY_KEY_REUSED",
          );
        }
        return prior;
      });
    });
    return {
      records: results,
      enforcementEnabled: this.enforcementEnabled,
      hashesVerified: true,
      draftDocumentRecorded: results.some(
        (r) => r.documentStatusSnapshot === ConsentDocumentStatus.draft,
      ),
    };
  }

  static listMine(userId: string) {
    return Promise.all([
      ConsentRepo.listForUser(userId),
      ConsentRepo.listOptionalForUser(userId),
    ]).then(([records, optionalPreferences]) => ({
      records,
      optionalPreferences,
    }));
  }

  static async listUser(userId: string, actor: AuditActor) {
    await recordAuditOrRefuse({
      actorId: actor.userId,
      actorEmail: actor.email,
      action: "consent.records.read",
      targetId: userId,
      outcome: "allowed",
    });
    const [records, optionalPreferences] = await Promise.all([
      ConsentRepo.listForUser(userId),
      ConsentRepo.listOptionalForUser(userId),
    ]);
    return { records, optionalPreferences };
  }

  static async recordOptional(
    userId: string,
    input: Omit<OptionalEventInput, "userId">,
  ) {
    if (!/^[A-Za-z0-9._:-]{8,100}$/.test(input.idempotencyKey)) {
      throw badRequest("A valid idempotency key is required.");
    }
    const record: OptionalEventInput = { ...input, userId };
    const prior = await ConsentRepo.findOptionalByIdempotency(
      userId,
      input.idempotencyKey,
    );
    if (prior) {
      if (
        prior.purpose !== record.purpose ||
        prior.action !== record.action ||
        prior.context !== record.context
      ) {
        throw new AppError(
          "This idempotency key was already used for a different preference.",
          409,
          "IDEMPOTENCY_KEY_REUSED",
        );
      }
      return prior;
    }
    try {
      return await ConsentRepo.createOptionalEvent(record);
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002"
      ) {
        const duplicate = await ConsentRepo.findOptionalByIdempotency(
          userId,
          input.idempotencyKey,
        );
        if (
          duplicate &&
          duplicate.purpose === record.purpose &&
          duplicate.action === record.action &&
          duplicate.context === record.context
        ) {
          return duplicate;
        }
      }
      throw error;
    }
  }
}
