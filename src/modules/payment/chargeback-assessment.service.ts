import type { ChargebackResponsibility } from "@prisma/client";
import { AppError, badRequest, notFound } from "../../utils/errors";
import { announceToAdmins } from "../../infrastructure/socket/invalidate";
import { recordAuditOrRefuse, type AuditActor } from "../audit/audit.service";
import ChargebackAssessmentRepo from "./chargeback-assessment.repository";

export interface Assessment {
  responsible: ChargebackResponsibility;
  providerId?: string;
  agreementId?: string;
  reason: string;
  evidence: string;
}

/**
 * Who was responsible for a chargeback (api#1003, Owner's decision D13). An admin
 * decides each one; nothing is assigned by itself. It is a record only: it
 * takes nothing from a provider and changes no payout.
 */
export default class ChargebackAssessmentSvc {
  static async list(disputeId: string) {
    const parties = await ChargebackAssessmentRepo.parties(disputeId);
    if (!parties) throw notFound("Chargeback");
    const [assessments, providers] = await Promise.all([
      ChargebackAssessmentRepo.list(disputeId),
      ChargebackAssessmentRepo.providers(parties.payees),
    ]);
    return { assessments, providers };
  }

  static async assess(disputeId: string, input: Assessment, actor: AuditActor) {
    const parties = await ChargebackAssessmentRepo.parties(disputeId);
    if (!parties) throw notFound("Chargeback");
    const { responsible, providerId, agreementId } = input;
    const audit = (outcome: "allowed" | "refused", extra: object = {}) =>
      recordAuditOrRefuse({
        actorId: actor.userId,
        actorEmail: actor.email,
        action: "payment.chargeback.assess",
        targetId: disputeId,
        outcome,
        metadata: { responsible, providerId, agreementId, ...extra },
      });

    if ([...parties.payers, ...parties.payees].includes(actor.userId)) {
      await audit("refused", { reason: "own_payment" });
      throw new AppError(
        "Another admin has to assess this: you made the payment or are paid from it.",
        403,
        "OWN_PAYMENT",
      );
    }
    if (providerId && !parties.payees.includes(providerId)) {
      throw badRequest("That provider isn't paid from this payment.");
    }
    if (
      agreementId &&
      !(await ChargebackAssessmentRepo.signedBy(agreementId, providerId ?? ""))
    ) {
      throw badRequest("That isn't a signed agreement of this provider.");
    }

    // Written first: nothing is recorded here that the audit log doesn't have.
    await audit("allowed");
    const saved = await ChargebackAssessmentRepo.create({
      ...input,
      disputeId,
      assessedById: actor.userId,
    });
    announceToAdmins("disputes");
    return saved;
  }
}
