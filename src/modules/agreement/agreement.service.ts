import {
  AgreementDisputeCategory,
  AgreementDisputeStatus,
  AgreementKind,
  AgreementSignerCapacity,
  AgreementStatus,
  AgreementTemplateVersion,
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
  hasRequirements,
  hasUnfinishedText,
  missingClauses,
  missingTerms,
  type Clause,
} from "./agreement.content";
import AgreementRepo, {
  OPEN_STATUSES,
  type AgreementWithVersion,
  type SentContent,
} from "./agreement.repository";
import {
  checkTerms,
  definitionProblems,
  type TermDefinition,
} from "./agreement.terms";
import { STANDARD_DRAFTS } from "./foxer-drafts";
import NotificationService from "../notifications/user-notification.service";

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

/** Notifications must not turn a committed signature/state change into a 500. */
async function notifyFoxer(
  userId: string,
  agreementId: string,
  type: string,
  title: string,
  message: string,
) {
  try {
    await NotificationService.create({
      userId,
      type,
      title,
      message,
      metadata: { agreementId },
    });
  } catch (error) {
    console.error("Could not notify Foxer about agreement", agreementId, error);
  }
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

/** Both sides must sign within this many days of sending. */
export const SIGNING_DEADLINE_DAYS = 30;

const REASON_REPLACED = "Another agreement for this role became active.";
const REASON_NOT_SIGNED = "Not signed by both sides in time.";
const REASON_EXPIRED =
  "Agreement reached its end date before signing was complete.";

const DAY_MS = 86_400_000;

const accountDeleted = () =>
  conflict("This person's account was deleted.", "ACCOUNT_DELETED");

const agreementContent = (version: AgreementTemplateVersion) => ({
  title: version.title,
  clauses: version.clauses as unknown as Clause[],
  termsDefinition: version.termsDefinition as unknown as TermDefinition[],
});

const unfinishedText = () =>
  new AppError(
    "This is still marked as a draft or has something to be decided. Finish it first.",
    422,
    "TEXT_UNFINISHED",
  );

/** Refuses once either date has passed; the hourly job closes it later. */
function assertCanStillSign(
  agreement: { expiresAt: Date | null; signBy: Date | null },
  now: Date,
) {
  if (ended(agreement.expiresAt, now)) throw pastItsEnd();
  if (ended(agreement.signBy, now)) {
    throw conflict(
      "The time to sign this agreement has passed. A new one has to be prepared.",
      "SIGNING_DEADLINE_PASSED",
    );
  }
}

export interface DisputeInput {
  statement: string;
  category: AgreementDisputeCategory;
  /** The booking it is about, if any. Holds the Foxer's payouts for it. */
  bookingId?: string;
}

const disputeClosed = () =>
  conflict(
    "This agreement dispute has already been decided.",
    "AGREEMENT_DISPUTE_CLOSED",
  );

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
    const start = content ?? STANDARD_DRAFTS[role];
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
      if (!hasRequirements(role)) {
        throw new AppError(
          "What this role's agreement must contain hasn't been decided yet, so it can't be published.",
          422,
          "REQUIREMENTS_UNDEFINED",
        );
      }
      const content = agreementContent(version);
      const { clauses, termsDefinition } = content;
      const missing = missingClauses(role, clauses);
      if (missing.length > 0) {
        throw new AppError(
          `These required clauses are missing: ${missing.join(", ")}.`,
          422,
          "CLAUSES_MISSING",
          { missing },
        );
      }
      const missingTermKeys = missingTerms(role, termsDefinition);
      if (missingTermKeys.length > 0) {
        throw new AppError(
          `These terms must be defined and required: ${missingTermKeys.join(", ")}.`,
          422,
          "TERMS_MISSING",
          { missing: missingTermKeys },
        );
      }
      if (hasUnfinishedText(content)) throw unfinishedText();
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
    const people = await AgreementRepo.findPeople(items.map((a) => a.userId));
    return {
      items: items.map((a) => ({ ...a, person: people.get(a.userId) ?? null })),
      page,
      total,
      totalPages: totalPages(total, limit),
    };
  }

  static async get(id: string) {
    const agreement = await AgreementRepo.findById(id);
    if (!agreement) throw notFound("Agreement");
    const { templateVersion, ...rest } = agreement;
    const events = await AgreementRepo.listEvents(id);
    const people = await AgreementRepo.findPeople([
      agreement.userId,
      ...events.flatMap((e) => e.actorId ?? []),
    ]);
    return {
      ...rest,
      // The account as it is now; the name that was signed is in the document.
      person: people.get(agreement.userId) ?? null,
      document: agreementDocument(agreement, templateVersion),
      events: events.map((e) => ({
        ...e,
        actorName: (e.actorId && people.get(e.actorId)?.name) || null,
      })),
    };
  }

  /** A draft on the role's published version. The Foxer can't see it yet. */
  static async prepare(input: PrepareInput, actor: AuditActor) {
    if (input.userId === actor.userId) {
      // There is no agreement yet, so the person is what it was about.
      await this.refuseOwn("agreement.prepare", input.userId, actor);
    }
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
    if (hasUnfinishedText({ ...agreementContent(version), terms })) {
      throw unfinishedText();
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
    await this.assertNotOwn(id, "agreement.send", actor);
    await AgreementRepo.transaction(async (tx) => {
      const agreement = await this.lockIn(tx, id, AgreementStatus.draft);
      const version = await AgreementRepo.shareVersion(
        tx,
        agreement.templateVersionId,
      );
      const now = new Date();
      if (ended(agreement.expiresAt, now)) throw pastItsEnd();
      if (version.status !== AgreementTemplateVersionStatus.published) {
        throw conflict(
          "A newer version of this agreement was published. Withdraw this one and prepare it again.",
          "VERSION_RETIRED",
        );
      }
      const foxer = await AgreementRepo.findUser(agreement.userId, tx);
      if (!foxer || foxer.deletedAt) throw accountDeleted();
      const document = agreementDocument(
        { ...agreement, partyName: foxer.name },
        version,
      );
      if (hasUnfinishedText(document)) throw unfinishedText();
      await this.move(
        tx,
        agreement,
        AgreementStatus.awaiting_acceptance,
        actor.userId,
        {
          sent: {
            contentHash: hashDocument(document),
            partyName: foxer.name,
            signBy: new Date(now.getTime() + SIGNING_DEADLINE_DAYS * DAY_MS),
          },
        },
      );
    });
    await recordChange(actor, "agreement.send", id, {});
    const result = await this.get(id);
    await notifyFoxer(
      result.userId,
      id,
      "FOXER_AGREEMENT_SENT",
      "FoxPassport agreement ready",
      "A FoxPassport agreement is ready for you to read and respond to.",
    );
    return result;
  }

  static async withdraw(id: string, reason: string, actor: AuditActor) {
    await this.assertNotOwn(id, "agreement.withdraw", actor);
    await AgreementRepo.transaction(async (tx) => {
      const agreement = await this.lockIn(tx, id, ...OPEN_STATUSES);
      await this.move(tx, agreement, AgreementStatus.withdrawn, actor.userId, {
        reason,
      });
    });
    await recordChange(actor, "agreement.withdraw", id, { reason });
    const result = await this.get(id);
    await notifyFoxer(
      result.userId,
      id,
      "FOXER_AGREEMENT_WITHDRAWN",
      "Agreement withdrawn",
      `FoxPassport withdrew this agreement. Reason: ${reason}`,
    );
    return result;
  }

  static async terminate(id: string, reason: string, actor: AuditActor) {
    await this.assertNotOwn(id, "agreement.terminate", actor);
    await AgreementRepo.transaction(async (tx) => {
      const agreement = await this.lockIn(tx, id, AgreementStatus.active);
      await this.move(tx, agreement, AgreementStatus.terminated, actor.userId, {
        reason,
      });
    });
    await recordChange(actor, "agreement.terminate", id, { reason });
    const result = await this.get(id);
    await notifyFoxer(
      result.userId,
      id,
      "FOXER_AGREEMENT_TERMINATED",
      "Agreement terminated",
      `FoxPassport terminated this agreement. Reason: ${reason}`,
    );
    return result;
  }

  static async openMyDispute(
    id: string,
    input: DisputeInput,
    person: AuditActor,
  ) {
    const agreement = this.assertMine(
      await AgreementRepo.findById(id),
      person.userId,
    );
    return this.openDispute(agreement, input, person);
  }

  static async openCompanyDispute(
    id: string,
    input: DisputeInput,
    actor: AuditActor,
  ) {
    const agreement = await this.assertNotOwn(
      id,
      "agreement.dispute.open",
      actor,
    );
    return this.openDispute(agreement, input, actor);
  }

  static async listMyDisputes(id: string, userId: string) {
    this.assertMine(await AgreementRepo.findById(id), userId);
    return AgreementRepo.listDisputes({ agreementId: id }, 1, 100);
  }

  static async listDisputes(
    status: AgreementDisputeStatus | undefined,
    page: number,
    limit: number,
  ) {
    const { items, total } = await AgreementRepo.listDisputes(
      status ? { status } : {},
      page,
      limit,
    );
    return { items, page, total, totalPages: totalPages(total, limit) };
  }

  static async getDispute(id: string) {
    const dispute = await AgreementRepo.findDispute(id);
    if (!dispute) throw notFound("Agreement dispute");
    return dispute;
  }

  static async addMyEvidence(
    id: string,
    disputeId: string,
    note: string,
    person: AuditActor,
  ) {
    this.assertMine(await AgreementRepo.findById(id), person.userId);
    const dispute = await this.getDispute(disputeId);
    if (dispute.agreementId !== id) throw notFound("Agreement dispute");
    return this.addEvidence(disputeId, note, person);
  }

  static async addCompanyEvidence(
    disputeId: string,
    note: string,
    actor: AuditActor,
  ) {
    const dispute = await this.getDispute(disputeId);
    await this.assertNotOwn(
      dispute.agreementId,
      "agreement.dispute.evidence",
      actor,
    );
    return this.addEvidence(disputeId, note, actor);
  }

  /** Records a refund or payout made because of the dispute. Moves no money. */
  static async addAdjustment(
    disputeId: string,
    input: { note: string; refundId?: string; payoutId?: string },
    actor: AuditActor,
  ) {
    const { note, refundId, payoutId } = input;
    const dispute = await this.getDispute(disputeId);
    await this.assertNotOwn(
      dispute.agreementId,
      "agreement.dispute.adjustment",
      actor,
    );
    const amount = refundId
      ? (await AgreementRepo.findRefundAmount(refundId))?.amount
      : (await AgreementRepo.findPayoutAmount(payoutId!, dispute.foxerId))
          ?.payoutAmount;
    if (!amount) throw notFound(refundId ? "Refund" : "Payout");
    const updated = await AgreementRepo.addDisputeAdjustment(
      disputeId,
      actor.userId,
      note,
      { refundId, payoutId, amount },
    );
    if (!updated) throw notFound("Agreement dispute");
    await recordChange(actor, "agreement.dispute.adjustment", disputeId, {
      refundId,
      payoutId,
      amount: amount.toFixed(2),
    });
    return updated;
  }

  /** Whoever opened a dispute never decides it (owner, 2026-12-29). */
  static async decideDispute(
    id: string,
    status: "resolved" | "dismissed",
    decision: string,
    actor: AuditActor,
  ) {
    const action = "agreement.dispute.decide";
    const dispute = await this.getDispute(id);
    await this.assertNotOwn(dispute.agreementId, action, actor);
    if (dispute.openedById === actor.userId) {
      await recordAudit({
        actorId: actor.userId,
        actorEmail: actor.email,
        action,
        targetId: id,
        outcome: "refused",
        metadata: { reason: "opened_by_actor" },
      });
      throw new AppError(
        "Another admin has to decide a dispute you opened.",
        403,
        "DISPUTE_OPENED_BY_YOU",
      );
    }
    const decided = await AgreementRepo.decideDispute(
      id,
      status,
      actor.userId,
      decision,
    );
    if (!decided) throw disputeClosed();
    await recordChange(actor, action, id, {
      agreementId: dispute.agreementId,
      status,
      decision,
    });
    return decided;
  }

  private static async addEvidence(
    disputeId: string,
    note: string,
    actor: AuditActor,
  ) {
    const updated = await AgreementRepo.addDisputeEvidence(
      disputeId,
      actor.userId,
      note,
    );
    if (!updated) throw disputeClosed();
    await recordChange(actor, "agreement.dispute.evidence", disputeId, {});
    return updated;
  }

  private static async openDispute(
    agreement: AgreementWithVersion,
    { statement, category, bookingId }: DisputeInput,
    actor: AuditActor,
  ) {
    const capacities = new Set(
      agreement.signatures.map((signature) => signature.capacity),
    );
    if (
      !agreement.contentHash ||
      !capacities.has(AgreementSignerCapacity.foxer) ||
      !capacities.has(AgreementSignerCapacity.company_representative)
    ) {
      throw wrongState(agreement.status);
    }
    if (
      bookingId &&
      !(await AgreementRepo.isPaidFor(agreement.userId, bookingId))
    ) {
      throw notFound("Booking");
    }
    const dispute = await AgreementRepo.createDispute({
      agreementId: agreement.id,
      foxerId: agreement.userId,
      category,
      bookingId,
      openedById: actor.userId,
      statement,
    });
    if (!dispute) {
      throw conflict(
        "There is already an open dispute about this. Add to that one instead.",
        "AGREEMENT_DISPUTE_OPEN",
      );
    }
    await recordChange(actor, "agreement.dispute.open", dispute.id, {
      agreementId: agreement.id,
      category,
      bookingId,
    });
    return dispute;
  }

  /**
   * Signs for the company, which makes the agreement active. The agreement it
   * amends or renews is replaced in the same step, so the person never has two
   * and never has none in between. Their other open agreements for the role
   * are withdrawn, so an old acceptance can't be used later.
   *
   * A version retired since sending doesn't matter: both sides sign the text
   * that was sent, and the signing deadline limits how old it can be.
   */
  static async countersign(
    id: string,
    actor: AuditActor,
    origin: RequestOrigin,
  ) {
    const { userId, role } = await this.assertNotOwn(
      id,
      "agreement.countersign",
      actor,
    );
    const withdrawn = await AgreementRepo.transaction(async (tx) => {
      await AgreementRepo.lockPersonRole(tx, userId, role);
      const agreement = await this.lockIn(
        tx,
        id,
        AgreementStatus.awaiting_countersignature,
      );
      const now = new Date();
      assertCanStillSign(agreement, now);
      const foxer = await AgreementRepo.findUser(userId, tx);
      if (!foxer || foxer.deletedAt) throw accountDeleted();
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
      assertCanStillSign(agreement, new Date());
      await this.sign(
        tx,
        id,
        actor.userId,
        AgreementSignerCapacity.company_representative,
        contentHash,
        origin,
      );
      await this.move(tx, agreement, AgreementStatus.active, actor.userId);
      return this.withdrawOthers(tx, agreement, actor.userId);
    });
    await recordChange(actor, "agreement.countersign", id, {});
    for (const other of withdrawn) {
      await recordChange(actor, "agreement.withdraw", other, {
        reason: REASON_REPLACED,
        activated: id,
      });
    }
    const result = await this.get(id);
    for (const other of withdrawn) {
      await notifyFoxer(
        result.userId,
        other,
        "FOXER_AGREEMENT_REPLACED",
        "Agreement replaced",
        "Another agreement for this role became active and replaced this one.",
      );
    }
    await notifyFoxer(
      result.userId,
      id,
      "FOXER_AGREEMENT_COUNTERSIGNED",
      "Agreement active",
      "FoxPassport countersigned your agreement. It is now active.",
    );
    return result;
  }

  private static async withdrawOthers(
    tx: AppTransactionClient,
    agreement: AgreementWithVersion,
    actorId: string,
  ): Promise<string[]> {
    const withdrawn: string[] = [];
    for (const { id } of await AgreementRepo.listOtherOpen(tx, agreement)) {
      const other = await AgreementRepo.lock(tx, id);
      if (!other || !OPEN_STATUSES.includes(other.status)) continue;
      await this.move(tx, other, AgreementStatus.withdrawn, actorId, {
        reason: REASON_REPLACED,
      });
      withdrawn.push(id);
    }
    return withdrawn;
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
    const closed =
      agreement.status === AgreementStatus.withdrawn ||
      agreement.status === AgreementStatus.terminated ||
      agreement.status === AgreementStatus.expired;
    return {
      id: agreement.id,
      status: agreement.status,
      // Why FoxPassport closed it.
      reason: closed
        ? ((await AgreementRepo.listEvents(id)).at(-1)?.reason ?? null)
        : null,
      signBy: agreement.signBy,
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
    person: AuditActor,
    shownHash: string,
    origin: RequestOrigin,
  ) {
    const { userId } = person;
    await AgreementRepo.transaction(async (tx) => {
      const agreement = this.assertMine(
        await AgreementRepo.lock(tx, id),
        userId,
      );
      this.assertIn(agreement, AgreementStatus.awaiting_acceptance);
      assertCanStillSign(agreement, new Date());
      const contentHash = this.verifiedHash(agreement);
      if (shownHash !== contentHash) {
        throw conflict(
          "This isn't the agreement you were shown. Read it again before you accept.",
          "AGREEMENT_CHANGED",
        );
      }
      const account = await AgreementRepo.findUser(userId, tx);
      if (account?.name !== agreement.partyName) {
        throw conflict(
          "Your account's name is different from the name in this agreement. Ask FoxPassport for a new one.",
          "NAME_CHANGED",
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
    await recordChange(person, "agreement.accept", id, {
      contentHash: shownHash,
    });
    return this.getMine(id, userId);
  }

  /**
   * Says no, or takes back an acceptance that isn't countersigned yet. The
   * signature stays on record; the agreement can't be used any more.
   */
  static async decline(id: string, person: AuditActor, reason?: string) {
    const { userId } = person;
    const from = await AgreementRepo.transaction(async (tx) => {
      const agreement = this.assertMine(
        await AgreementRepo.lock(tx, id),
        userId,
      );
      this.assertIn(
        agreement,
        AgreementStatus.awaiting_acceptance,
        AgreementStatus.awaiting_countersignature,
      );
      await this.move(tx, agreement, AgreementStatus.declined, userId, {
        reason,
      });
      return agreement.status;
    });
    await recordChange(person, "agreement.decline", id, { from, reason });
    return this.getMine(id, userId);
  }

  // --- System -------------------------------------------------------------

  /**
   * Closes what has run out: active agreements past their end date expire, and
   * open ones past it or past their signing deadline are withdrawn. Not
   * "expired" for those, because a renewal may follow an expired agreement and
   * these were never in force. Idempotent.
   */
  static async closeDue(now = new Date()): Promise<number> {
    let closed = 0;
    for (const {
      id,
      userId,
      status,
      expiresAt,
      signBy,
    } of await AgreementRepo.listDue(now)) {
      const active = status === AgreementStatus.active;
      const expired = expiresAt !== null && expiresAt <= now;
      try {
        const moved = await AgreementRepo.transaction((tx) =>
          AgreementRepo.move(
            tx,
            id,
            status,
            active ? AgreementStatus.expired : AgreementStatus.withdrawn,
            {
              actorId: null,
              reason: active
                ? undefined
                : expired
                  ? REASON_EXPIRED
                  : REASON_NOT_SIGNED,
            },
          ),
        );
        if (moved) {
          closed += 1;
          await notifyFoxer(
            userId,
            id,
            expired
              ? "FOXER_AGREEMENT_EXPIRED"
              : "FOXER_AGREEMENT_SIGNING_DEADLINE_MISSED",
            expired ? "Agreement expired" : "Agreement signing deadline missed",
            expired
              ? "Your FoxPassport agreement has reached its end date."
              : `The agreement was not signed by the deadline${signBy ? ` of ${signBy.toISOString()}` : ""}.`,
          );
        }
      } catch (e) {
        // One bad row must not keep the others open.
        console.error("Closing an agreement failed", id, e);
      }
    }
    return closed;
  }

  // --- Shared -------------------------------------------------------------

  /**
   * An admin who is the Foxer can't act for the company on their own
   * agreement. The person on an agreement never changes, so no lock is needed.
   */
  private static async assertNotOwn(
    id: string,
    action: string,
    actor: AuditActor,
  ) {
    const agreement = await AgreementRepo.findById(id);
    if (!agreement) throw notFound("Agreement");
    if (agreement.userId === actor.userId) {
      await this.refuseOwn(action, id, actor);
    }
    return agreement;
  }

  private static async refuseOwn(
    action: string,
    targetId: string,
    actor: AuditActor,
  ): Promise<never> {
    await recordAudit({
      actorId: actor.userId,
      actorEmail: actor.email,
      action,
      targetId,
      outcome: "refused",
      metadata: { reason: "own_agreement" },
    });
    throw new AppError(
      "You can't act for FoxPassport on your own agreement.",
      403,
      "OWN_AGREEMENT",
    );
  }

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
    extra: { reason?: string; sent?: SentContent } = {},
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
