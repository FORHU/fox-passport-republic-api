import {
  AgreementKind,
  AgreementSignerCapacity,
  AgreementStatus,
  AgreementTemplateVersionStatus,
  Prisma,
  RoleType,
} from "@prisma/client";
import { AppError, badRequest, conflict, notFound } from "../../utils/errors";
import { totalPages } from "../../utils/pagination";
import type { AppTransactionClient } from "../../utils/prisma";
import {
  recordAudit,
  recordChange,
  type AuditActor,
} from "../audit/audit.service";
import {
  agreementDocument,
  hashDocument,
  hasUnfinishedText,
  missingClauses,
  type Clause,
} from "./agreement.content";
import AgreementRepo, {
  type AgreementWithVersion,
} from "./agreement.repository";
import {
  checkTerms,
  definitionProblems,
  type TermDefinition,
} from "./agreement.terms";
import { EVENT_FOXER_DRAFT } from "./event-foxer.draft";

export interface VersionContent {
  title: string;
  clauses: Clause[];
  termsDefinition: TermDefinition[];
}

export interface PrepareInput {
  userId: string;
  role: RoleType;
  kind: AgreementKind;
  previousAgreementId?: string;
  terms: Record<string, unknown>;
  effectiveAt: Date;
  expiresAt?: Date | null;
}

/** Where a signature came from, as the sign-in sessions already record it. */
export interface RequestOrigin {
  ipAddress?: string;
  userAgent?: string;
}

const json = (value: unknown) => value as Prisma.InputJsonValue;

const ended = (expiresAt: Date | null, now: Date) =>
  expiresAt !== null && expiresAt <= now;

const wrongState = (status: AgreementStatus) =>
  conflict(
    `This agreement is ${status.replace(/_/g, " ")}, so this can't be done.`,
    "AGREEMENT_WRONG_STATE",
  );

const alreadyActive = () =>
  conflict(
    "This person already has an active agreement for this role. Prepare an amendment or a renewal of it instead.",
    "AGREEMENT_ALREADY_ACTIVE",
  );

const pastItsEnd = () =>
  conflict("This agreement's end date has passed.", "AGREEMENT_ENDED");

/** The states FoxPassport can still take an agreement back from. */
const OPEN: readonly AgreementStatus[] = [
  AgreementStatus.draft,
  AgreementStatus.awaiting_acceptance,
  AgreementStatus.awaiting_countersignature,
];

/**
 * Agreements between Foxers and the company operating FoxPassport (api#942,
 * docs/adr/0016). Nothing else reads these yet: no role, booking or payout
 * depends on an agreement in this phase.
 */
export default class AgreementSvc {
  // --- Template versions --------------------------------------------------

  static listVersions(role?: RoleType) {
    return AgreementRepo.listVersions(role);
  }

  /**
   * A new draft version. Without content it starts from the standard draft
   * text, which only the Event Foxer has so far.
   */
  static async createVersion(
    role: RoleType,
    content: VersionContent | undefined,
    actor: AuditActor,
  ) {
    const start =
      content ?? (role === RoleType.eventFoxer ? EVENT_FOXER_DRAFT : undefined);
    if (!start) {
      throw badRequest(
        "There is no standard draft for this role yet. Send the title, clauses and terms.",
        "NO_STANDARD_DRAFT",
      );
    }
    this.assertDefinition(start.termsDefinition);
    const version = await AgreementRepo.transaction(async (tx) => {
      const template = await AgreementRepo.lockTemplate(tx, role);
      return AgreementRepo.createVersion(tx, {
        templateId: template.id,
        version: await AgreementRepo.nextVersionNumber(tx, template.id),
        title: start.title,
        clauses: json(start.clauses),
        termsDefinition: json(start.termsDefinition),
        createdById: actor.userId,
      });
    });
    await recordChange(actor, "agreementTemplate.create", version.id, {
      current: { role, version: version.version },
    });
    return version;
  }

  static async updateVersion(
    id: string,
    patch: Partial<VersionContent>,
    actor: AuditActor,
  ) {
    if (patch.termsDefinition) this.assertDefinition(patch.termsDefinition);
    const { before, after } = await AgreementRepo.transaction(async (tx) => {
      const before = await this.lockDraftVersion(tx, id);
      const after = await AgreementRepo.updateVersion(tx, id, {
        title: patch.title,
        clauses: patch.clauses && json(patch.clauses),
        termsDefinition: patch.termsDefinition && json(patch.termsDefinition),
      });
      return { before, after };
    });
    const pick = (v: typeof after) => ({
      title: v.title,
      clauses: v.clauses,
      termsDefinition: v.termsDefinition,
    });
    await recordChange(actor, "agreementTemplate.update", id, {
      previous: pick(before),
      current: pick(after),
    });
    return after;
  }

  /** Publishes a draft and retires the version it replaces. */
  static async publishVersion(id: string, actor: AuditActor) {
    const now = new Date();
    const published = await AgreementRepo.transaction(async (tx) => {
      const version = await this.lockDraftVersion(tx, id);
      const { role } = version.template;
      const clauses = version.clauses as unknown as Clause[];
      const missing = missingClauses(role, clauses);
      if (missing.length > 0) {
        throw new AppError(
          `These required clauses are missing: ${missing.join(", ")}.`,
          422,
          "CLAUSES_MISSING",
          { missing },
        );
      }
      if (hasUnfinishedText(version.title, clauses)) {
        throw new AppError(
          "This text is still marked as a draft or has something to be decided. Finish it before publishing.",
          422,
          "TEXT_UNFINISHED",
        );
      }
      await AgreementRepo.lockTemplate(tx, role);
      await AgreementRepo.retirePublished(tx, version.templateId, now);
      return AgreementRepo.updateVersion(tx, id, {
        status: AgreementTemplateVersionStatus.published,
        publishedAt: now,
        publishedById: actor.userId,
      });
    });
    await recordChange(actor, "agreementTemplate.publish", id, {
      current: { version: published.version },
    });
    return published;
  }

  private static async lockDraftVersion(tx: AppTransactionClient, id: string) {
    const version = await AgreementRepo.lockVersion(tx, id);
    if (!version) throw notFound("Template version");
    if (version.status !== AgreementTemplateVersionStatus.draft) {
      throw conflict(
        "A published version can't be changed. Create a new version instead.",
        "VERSION_NOT_DRAFT",
      );
    }
    return version;
  }

  private static assertDefinition(definition: TermDefinition[]) {
    const problems = definitionProblems(definition);
    if (problems.length > 0) {
      throw badRequest(problems.join(". "), "INVALID_TERMS_DEFINITION");
    }
  }

  // --- For admins ---------------------------------------------------------

  static async list(
    filter: { userId?: string; role?: RoleType; status?: AgreementStatus },
    page: number,
    limit: number,
  ) {
    const { items, total } = await AgreementRepo.list(filter, page, limit);
    return { items, page, total, totalPages: totalPages(total, limit) };
  }

  static async get(id: string) {
    const agreement = await AgreementRepo.findById(id);
    if (!agreement) throw notFound("Agreement");
    const { templateVersion, ...rest } = agreement;
    return {
      ...rest,
      document: agreementDocument(agreement, templateVersion),
      events: await AgreementRepo.listEvents(id),
    };
  }

  /** A draft on the role's published version. The Foxer can't see it yet. */
  static async prepare(input: PrepareInput, actor: AuditActor) {
    const now = new Date();
    const expiresAt = input.expiresAt ?? null;
    if (expiresAt && expiresAt <= input.effectiveAt) {
      throw badRequest("The end date must be after the effective date.");
    }
    if (ended(expiresAt, now)) {
      throw badRequest("The end date has already passed.");
    }
    const user = await AgreementRepo.findUser(input.userId);
    if (!user || user.deletedAt) throw notFound("User");
    const version = await AgreementRepo.findPublished(input.role);
    if (!version) {
      throw conflict(
        "There is no published agreement for this role yet.",
        "NO_PUBLISHED_TEMPLATE",
      );
    }
    const { terms, problems } = checkTerms(
      version.termsDefinition as unknown as TermDefinition[],
      input.terms,
    );
    if (problems.length > 0) {
      throw new AppError(`${problems.join(". ")}.`, 400, "INVALID_TERMS", {
        problems,
      });
    }
    if (input.previousAgreementId) {
      const previous = await AgreementRepo.findById(input.previousAgreementId);
      if (
        !previous ||
        previous.userId !== input.userId ||
        previous.role !== input.role
      ) {
        throw notFound("The agreement to replace");
      }
      this.assertReplaceable(input.kind, previous.status);
    }
    const agreement = await AgreementRepo.create(
      {
        userId: input.userId,
        role: input.role,
        kind: input.kind,
        previousAgreementId: input.previousAgreementId,
        templateVersionId: version.id,
        terms: json(terms),
        effectiveAt: input.effectiveAt,
        expiresAt,
        createdById: actor.userId,
      },
      actor.userId,
    );
    await recordChange(actor, "agreement.prepare", agreement.id, {
      current: {
        userId: agreement.userId,
        role: agreement.role,
        kind: agreement.kind,
        templateVersionId: version.id,
        terms,
      },
    });
    return agreement;
  }

  /** Shows it to the Foxer. From here its text and terms are fixed. */
  static async send(id: string, actor: AuditActor) {
    await AgreementRepo.transaction(async (tx) => {
      const agreement = await this.lockIn(tx, id, AgreementStatus.draft);
      if (ended(agreement.expiresAt, new Date())) throw pastItsEnd();
      const { templateVersion } = agreement;
      if (templateVersion.status !== AgreementTemplateVersionStatus.published) {
        throw conflict(
          "A newer version of this agreement was published. Withdraw this one and prepare it again.",
          "VERSION_RETIRED",
        );
      }
      await this.move(
        tx,
        agreement,
        AgreementStatus.awaiting_acceptance,
        actor.userId,
        {
          contentHash: hashDocument(
            agreementDocument(agreement, templateVersion),
          ),
        },
      );
    });
    await recordChange(actor, "agreement.send", id, {});
    return this.get(id);
  }

  static async withdraw(id: string, reason: string, actor: AuditActor) {
    await AgreementRepo.transaction(async (tx) => {
      const agreement = await this.lockIn(tx, id, ...OPEN);
      await this.move(tx, agreement, AgreementStatus.withdrawn, actor.userId, {
        reason,
      });
    });
    await recordChange(actor, "agreement.withdraw", id, { reason });
    return this.get(id);
  }

  static async terminate(id: string, reason: string, actor: AuditActor) {
    await AgreementRepo.transaction(async (tx) => {
      const agreement = await this.lockIn(tx, id, AgreementStatus.active);
      await this.move(tx, agreement, AgreementStatus.terminated, actor.userId, {
        reason,
      });
    });
    await recordChange(actor, "agreement.terminate", id, { reason });
    return this.get(id);
  }

  /**
   * Signs for the company, which makes the agreement active. The agreement it
   * amends or renews is replaced in the same step, so the person never has two
   * and never has none in between.
   */
  static async countersign(
    id: string,
    actor: AuditActor,
    origin: RequestOrigin,
  ) {
    const now = new Date();
    try {
      await AgreementRepo.transaction(async (tx) => {
        const agreement = await this.lockIn(
          tx,
          id,
          AgreementStatus.awaiting_countersignature,
        );
        if (agreement.userId === actor.userId) {
          throw new AppError(
            "You can't sign your own agreement for FoxPassport.",
            403,
            "OWN_AGREEMENT",
          );
        }
        if (ended(agreement.expiresAt, now)) throw pastItsEnd();
        const foxer = await AgreementRepo.findUser(agreement.userId, tx);
        if (!foxer || foxer.deletedAt) {
          throw conflict(
            "This person's account was deleted.",
            "ACCOUNT_DELETED",
          );
        }
        const contentHash = this.verifiedHash(agreement);
        const acceptance = agreement.signatures.find(
          (s) => s.capacity === AgreementSignerCapacity.foxer,
        );
        if (acceptance?.contentHash !== contentHash) {
          throw conflict(
            "The acceptance doesn't match this agreement.",
            "AGREEMENT_CHANGED",
          );
        }
        await this.makeRoom(tx, agreement, actor.userId, now);
        await this.sign(
          tx,
          id,
          actor.userId,
          AgreementSignerCapacity.company_representative,
          contentHash,
          origin,
        );
        await this.move(tx, agreement, AgreementStatus.active, actor.userId);
      });
    } catch (e) {
      if (e instanceof AppError && e.code === "OWN_AGREEMENT") {
        await recordAudit({
          actorId: actor.userId,
          actorEmail: actor.email,
          action: "agreement.countersign",
          targetId: id,
          outcome: "refused",
          metadata: { reason: "own_agreement" },
        });
      }
      // Two agreements for one person and role signed at once: the partial
      // unique index lets one through.
      if (
        e instanceof Prisma.PrismaClientKnownRequestError &&
        e.code === "P2002"
      ) {
        throw alreadyActive();
      }
      throw e;
    }
    await recordChange(actor, "agreement.countersign", id, {});
    return this.get(id);
  }

  /** Ends whatever the new agreement replaces, or refuses. */
  private static async makeRoom(
    tx: AppTransactionClient,
    agreement: AgreementWithVersion,
    actorId: string,
    now: Date,
  ) {
    const active = await AgreementRepo.findActive(
      tx,
      agreement.userId,
      agreement.role,
    );
    // Past its end date, but the hourly job hasn't reached it yet.
    if (active && ended(active.expiresAt, now)) {
      await this.move(tx, active, AgreementStatus.expired, null);
    }
    if (agreement.previousAgreementId) {
      const previous = await AgreementRepo.lock(
        tx,
        agreement.previousAgreementId,
      );
      this.assertReplaceable(agreement.kind, previous!.status);
      if (previous!.status === AgreementStatus.active) {
        if (agreement.effectiveAt > now) {
          throw conflict(
            "Signing this ends the current agreement at once. Sign it on or after its effective date.",
            "NOT_YET_EFFECTIVE",
          );
        }
        await this.move(tx, previous!, AgreementStatus.superseded, actorId);
        return;
      }
    }
    if (await AgreementRepo.findActive(tx, agreement.userId, agreement.role)) {
      throw alreadyActive();
    }
  }

  /** An amendment changes a running agreement; a renewal may follow an ended one. */
  private static assertReplaceable(
    kind: AgreementKind,
    status: AgreementStatus,
  ) {
    if (status === AgreementStatus.active) return;
    if (kind === AgreementKind.renewal && status === AgreementStatus.expired) {
      return;
    }
    throw conflict(
      "The agreement this one replaces is no longer in force.",
      "PREVIOUS_NOT_IN_FORCE",
    );
  }

  // --- For the Foxer ------------------------------------------------------

  /** Everything sent to them. One never sent has no hash, and isn't theirs to see. */
  static async listMine(userId: string, page: number, limit: number) {
    const { items, total } = await AgreementRepo.list(
      { userId, contentHash: { not: null } },
      page,
      limit,
    );
    return { items, page, total, totalPages: totalPages(total, limit) };
  }

  static async getMine(id: string, userId: string) {
    const agreement = this.assertMine(await AgreementRepo.findById(id), userId);
    return {
      id: agreement.id,
      status: agreement.status,
      contentHash: agreement.contentHash,
      document: agreementDocument(agreement, agreement.templateVersion),
      signatures: agreement.signatures.map((s) => ({
        capacity: s.capacity,
        signerName: s.signerName,
        contentHash: s.contentHash,
        signedAt: s.signedAt,
      })),
    };
  }

  /** `shownHash` is what the person had in front of them when they agreed. */
  static async accept(
    id: string,
    userId: string,
    shownHash: string,
    origin: RequestOrigin,
  ) {
    await AgreementRepo.transaction(async (tx) => {
      const agreement = this.assertMine(
        await AgreementRepo.lock(tx, id),
        userId,
      );
      this.assertIn(agreement, AgreementStatus.awaiting_acceptance);
      if (ended(agreement.expiresAt, new Date())) throw pastItsEnd();
      const contentHash = this.verifiedHash(agreement);
      if (shownHash !== contentHash) {
        throw conflict(
          "This isn't the agreement you were shown. Read it again before you accept.",
          "AGREEMENT_CHANGED",
        );
      }
      await this.sign(
        tx,
        id,
        userId,
        AgreementSignerCapacity.foxer,
        contentHash,
        origin,
      );
      await this.move(
        tx,
        agreement,
        AgreementStatus.awaiting_countersignature,
        userId,
      );
    });
    return this.getMine(id, userId);
  }

  static async decline(id: string, userId: string, reason?: string) {
    await AgreementRepo.transaction(async (tx) => {
      const agreement = this.assertMine(
        await AgreementRepo.lock(tx, id),
        userId,
      );
      this.assertIn(agreement, AgreementStatus.awaiting_acceptance);
      await this.move(tx, agreement, AgreementStatus.declined, userId, {
        reason,
      });
    });
    return this.getMine(id, userId);
  }

  // --- System -------------------------------------------------------------

  /** Marks agreements past their end date as expired. Idempotent. */
  static async expireDue(now = new Date()): Promise<number> {
    const due = await AgreementRepo.listLapsed(now, 200);
    let expired = 0;
    for (const { id } of due) {
      const moved = await AgreementRepo.transaction((tx) =>
        AgreementRepo.move(
          tx,
          id,
          AgreementStatus.active,
          AgreementStatus.expired,
          { actorId: null },
        ),
      );
      if (moved) expired += 1;
    }
    return expired;
  }

  // --- Shared -------------------------------------------------------------

  /** Someone else's, or one not sent yet, looks the same as none at all. */
  private static assertMine(
    agreement: AgreementWithVersion | null,
    userId: string,
  ): AgreementWithVersion {
    if (!agreement || agreement.userId !== userId || !agreement.contentHash) {
      throw notFound("Agreement");
    }
    return agreement;
  }

  private static assertIn(
    agreement: { status: AgreementStatus },
    ...allowed: readonly AgreementStatus[]
  ) {
    if (!allowed.includes(agreement.status)) throw wrongState(agreement.status);
  }

  private static async lockIn(
    tx: AppTransactionClient,
    id: string,
    ...allowed: readonly AgreementStatus[]
  ): Promise<AgreementWithVersion> {
    const agreement = await AgreementRepo.lock(tx, id);
    if (!agreement) throw notFound("Agreement");
    this.assertIn(agreement, ...allowed);
    return agreement;
  }

  /** The stored hash, once it is shown to still match the stored text and terms. */
  private static verifiedHash(agreement: AgreementWithVersion): string {
    const hash = hashDocument(
      agreementDocument(agreement, agreement.templateVersion),
    );
    if (hash !== agreement.contentHash) {
      throw conflict(
        "This agreement's text or terms no longer match what was sent.",
        "AGREEMENT_CHANGED",
      );
    }
    return hash;
  }

  private static async sign(
    tx: AppTransactionClient,
    agreementId: string,
    signerId: string,
    capacity: AgreementSignerCapacity,
    contentHash: string,
    origin: RequestOrigin,
  ) {
    const signer = await AgreementRepo.findUser(signerId, tx);
    if (!signer || signer.deletedAt) throw notFound("User");
    await AgreementRepo.sign(tx, {
      agreementId,
      signerId,
      signerName: signer.name,
      capacity,
      contentHash,
      ipAddress: origin.ipAddress,
      userAgent: origin.userAgent,
    });
  }

  private static async move(
    tx: AppTransactionClient,
    agreement: { id: string; status: AgreementStatus },
    to: AgreementStatus,
    actorId: string | null,
    extra: { reason?: string; contentHash?: string } = {},
  ) {
    const moved = await AgreementRepo.move(
      tx,
      agreement.id,
      agreement.status,
      to,
      { actorId, ...extra },
    );
    if (!moved) throw wrongState(agreement.status);
  }
}
