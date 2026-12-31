import type { FeePolicyVersion } from "@prisma/client";
import { UNIFIED_FEE_ACTIVATION_ALLOWED } from "../../config";
import { AppError, conflict, notFound } from "../../utils/errors";
import { recordChange, type AuditActor } from "../audit/audit.service";
import PlatformFeeConfigSvc from "../platform-fee-config/platform-fee-config.service";
import FeePolicyRepo from "./fee-policy.repository";
import {
  FEE_SCOPES,
  serviceFeePercent,
  toPolicy,
  type FeePolicy,
  type FeeScope,
} from "./fee-policy";

export interface FeePolicyDraftInput {
  percentage: number;
  overridesEnabled: boolean;
  /** Rates for one kind of booking; null or absent uses `percentage`. */
  overrides: Partial<Record<FeeScope, number | null>>;
  note?: string | null;
}

const SCOPE_LABELS: Record<FeeScope, string> = {
  event: "Events and packages",
  venue: "Venues",
  asset: "Gear",
  service: "Services",
};

function view(row: FeePolicyVersion) {
  return {
    id: row.id,
    version: row.version,
    mode: row.mode,
    percentage: row.percentage?.toNumber() ?? null,
    overridesEnabled: row.overridesEnabled,
    overrides: Object.fromEntries(
      FEE_SCOPES.map((s) => [s, row[`${s}Percentage`]?.toNumber() ?? null]),
    ) as Record<FeeScope, number | null>,
    note: row.note,
    approvalReference: row.approvalReference,
    activatedAt: row.activatedAt,
    updatedAt: row.updatedAt,
  };
}

const draftGone = () =>
  conflict(
    "This draft changed since you opened it. Check it again before you continue.",
    "FEE_POLICY_DRAFT_CHANGED",
  );

/** What an admin sees and does about the one FoxPassport service fee. */
export default class FeePolicySvc {
  /** The policy in force, the draft beside it, and every version before. */
  static async overview() {
    const [versions, draft, settings] = await Promise.all([
      FeePolicyRepo.findActivated(),
      FeePolicyRepo.findDraft(),
      PlatformFeeConfigSvc.settings(),
    ]);
    const current = toPolicy(versions[0] ?? null);
    const rate = (key: string) => settings.find((s) => s.key === key);
    const separate = {
      event: {
        percentage: rate("event_item")?.percentage ?? null,
        processingPercentage: rate("event_processing")?.percentage ?? 0,
        fixedAmount: null,
      },
      ...(Object.fromEntries(
        (["venue", "asset", "service"] as const).map((s) => [
          s,
          {
            percentage: rate(s)?.percentage ?? null,
            processingPercentage: 0,
            fixedAmount: rate(s)?.fixedAmount ?? null,
          },
        ]),
      ) as Record<Exclude<FeeScope, "event">, FeeParts>),
    };
    const partsOf = (policy: FeePolicy, scope: FeeScope): FeeParts =>
      policy.mode === "legacy"
        ? separate[scope]
        : {
            percentage: serviceFeePercent(policy, scope),
            processingPercentage: 0,
            fixedAmount: null,
          };
    const drafted = draft && toPolicy(draft);
    return {
      mode: current.mode,
      current: versions[0] ? view(versions[0]) : null,
      draft: draft && view(draft),
      history: versions.map(view),
      /** Off until the owner approves the rate (a server setting). */
      activationAllowed: UNIFIED_FEE_ACTIVATION_ALLOWED,
      /** Each kind of booking's fees now, and under the draft. */
      comparison: FEE_SCOPES.map((scope) => ({
        scope,
        label: SCOPE_LABELS[scope],
        now: partsOf(current, scope),
        draft: drafted && partsOf(drafted, scope),
      })),
    };
  }

  /** Writes the one draft. Changes no price. */
  static async saveDraft(input: FeePolicyDraftInput, actor: AuditActor) {
    const data = {
      mode: "unified" as const,
      percentage: input.percentage,
      overridesEnabled: input.overridesEnabled,
      eventPercentage: input.overrides.event ?? null,
      venuePercentage: input.overrides.venue ?? null,
      assetPercentage: input.overrides.asset ?? null,
      servicePercentage: input.overrides.service ?? null,
      note: input.note?.trim() || null,
    };
    const existing = await FeePolicyRepo.findDraft();
    let id = existing?.id;
    if (id) {
      if (!(await FeePolicyRepo.updateDraft(id, data))) throw draftGone();
    } else {
      try {
        id = (
          await FeePolicyRepo.create({ ...data, createdById: actor.userId })
        ).id;
      } catch (e) {
        // Someone else started the draft at the same moment.
        if ((e as { code?: string }).code === "P2002") throw draftGone();
        throw e;
      }
    }
    const saved = view((await FeePolicyRepo.findById(id))!);
    await recordChange(actor, "feePolicy.draft", id, {
      previous: existing && view(existing),
      current: saved,
    });
    return saved;
  }

  static async discardDraft(actor: AuditActor) {
    const draft = await FeePolicyRepo.findDraft();
    if (!draft) throw notFound("Draft");
    if (!(await FeePolicyRepo.deleteDraft(draft.id))) throw draftGone();
    await recordChange(actor, "feePolicy.discard", draft.id, {
      previous: view(draft),
    });
  }

  /**
   * Puts the draft in force for bookings made from now on. `reviewedAt` is the
   * draft's `updatedAt` the admin saw, so nobody activates a rate they didn't
   * read. There is nothing else to switch off: the engine reads one policy.
   */
  static async activate(
    input: { id: string; reviewedAt: Date; approvalReference: string },
    actor: AuditActor,
  ) {
    if (!UNIFIED_FEE_ACTIVATION_ALLOWED) {
      throw new AppError(
        "The service fee isn't approved yet, so it can't be activated. You can still change the draft.",
        409,
        "FEE_POLICY_NOT_APPROVED",
      );
    }
    const previous = await FeePolicyRepo.current();
    const done = await FeePolicyRepo.activateDraft(input.id, input.reviewedAt, {
      activatedAt: new Date(),
      activatedById: actor.userId,
      approvalReference: input.approvalReference.trim(),
    });
    if (!done) throw draftGone();
    return this.recordActivation(input.id, previous, actor);
  }

  /** New bookings pay the older separate fees again. Always allowed. */
  static async returnToLegacy(
    input: { approvalReference: string; note?: string | null },
    actor: AuditActor,
  ) {
    const previous = await FeePolicyRepo.current();
    if (toPolicy(previous).mode === "legacy") {
      throw conflict(
        "The separate fees are already in force.",
        "FEE_POLICY_UNCHANGED",
      );
    }
    const row = await FeePolicyRepo.create({
      mode: "legacy",
      note: input.note?.trim() || null,
      createdById: actor.userId,
      activatedById: actor.userId,
      activatedAt: new Date(),
      approvalReference: input.approvalReference.trim(),
    });
    return this.recordActivation(row.id, previous, actor);
  }

  private static async recordActivation(
    id: string,
    previous: FeePolicyVersion | null,
    actor: AuditActor,
  ) {
    const current = view((await FeePolicyRepo.findById(id))!);
    await recordChange(actor, "feePolicy.activate", id, {
      previous: previous && view(previous),
      current,
    });
    return current;
  }
}

interface FeeParts {
  percentage: number | null;
  processingPercentage: number;
  fixedAmount: number | null;
}
