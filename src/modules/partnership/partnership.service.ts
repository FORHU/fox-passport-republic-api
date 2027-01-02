import { prisma } from "../../utils/prisma";
import {
  Prisma,
  PartnershipProposal,
  PartnershipProposalStatus,
  PartnershipType,
  InvoiceSourceType,
  Event,
  Venue,
  FundingRequestStatus,
} from "@prisma/client";
import { AuthenticatedUser } from "../../types/auth";
import InvoiceSvc from "../payment/invoice.service";
import FundingRequestRepo from "../funding-request/funding-request.repository";
import NotificationService from "../notifications/user-notification.service";
import InvestmentRepo from "../investment/investment.repository";
import { AppError, badRequest, forbidden, notFound } from "../../utils/errors";

export interface ProposalPayment {
  required: boolean;
  invoiceId?: string | null;
  status?: string;
}

type ProposalWithRelations = PartnershipProposal & {
  targetEvent?: Event | null;
  targetVenue?: Venue | null;
};

export type ProposalWithPayment = PartnershipProposal & {
  payment: ProposalPayment;
  canAccept: boolean;
  canReject: boolean;
  canWithdraw: boolean;
};

export interface CreateProposalDto {
  targetEventId?: string;
  targetVenueId?: string;
  partnershipType: PartnershipType;
  title: string;
  description: string;
  proposedAmount?: number;
  /** Investment proposals only; copied to the investment on accept. */
  revenueSharePercent?: number;
  /** The Event Foxer's funding request this answers, if any. */
  fundingRequestId?: string;
  proposedContribution?: string;
  proposedBenefits?: string;
}

export class PartnershipSvc {
  /**
   * The computed `payment` sub-object every proposal read attaches — reused
   * by `getProposal` and `listProposals` so "is this payable, and what's it
   * cost" is derived in one place. `required` is true only for an accepted
   * sponsorship, the one type this checkout flow actually handles (see
   * `PartnershipCheckoutSvc`); investment/resource_contribution/
   * business_partnership stay `required: false` until a payable transaction
   * is explicitly modeled for them. `invoiceId`/`status` are only present
   * once a checkout has actually been initiated — a proposal that's
   * payable but hasn't been paid-for-yet has nothing to report beyond that.
   */
  private static async attachPayment(
    proposal: PartnershipProposal,
  ): Promise<PartnershipProposal & { payment: ProposalPayment }> {
    const required =
      proposal.partnershipType === PartnershipType.sponsorship &&
      proposal.status === PartnershipProposalStatus.accepted;

    if (!required) {
      return { ...proposal, payment: { required: false } };
    }

    const invoice = await InvoiceSvc.findInvoiceForSource(
      InvoiceSourceType.sponsorship,
      proposal.id,
    );

    return {
      ...proposal,
      payment: invoice
        ? { required: true, invoiceId: invoice.id, status: invoice.status }
        : // `invoiceId` explicit `null` rather than omitted — a consumer can
          // rely on the key always being present once `required` is true,
          // rather than branching on whether it exists at all.
          { required: true, invoiceId: null, status: "pending" },
    };
  }

  // Computed server-side, per viewer, the same way BookingEditRequestSvc's
  // canApprove/canDecline/canWithdraw are — never left as client-trusted
  // optional fields. The pre-existing bug this replaces: the frontend's
  // ProposalActions.tsx has always gated its Accept/Reject/Withdraw buttons
  // on these exact field names, but nothing here ever set them, so `payment
  // required` aside, those buttons have never rendered for anyone.
  private static computeActions(
    proposal: ProposalWithRelations,
    viewerId?: string,
  ): { canAccept: boolean; canReject: boolean; canWithdraw: boolean } {
    const isPending = proposal.status === PartnershipProposalStatus.pending;
    const ownerId =
      proposal.targetEvent?.organizerId ??
      proposal.targetVenue?.mayorId ??
      null;
    // Mirrors acceptProposal's own "a Partner cannot accept their own
    // proposal" guard, in case a proposal ever targets something the
    // proposing partner also owns.
    const isOwner =
      !!viewerId &&
      !!ownerId &&
      viewerId === ownerId &&
      viewerId !== proposal.partnerId;

    return {
      canAccept: isPending && isOwner,
      canReject: isPending && isOwner,
      canWithdraw: isPending && !!viewerId && viewerId === proposal.partnerId,
    };
  }

  private static async attachViewerFields(
    proposal: ProposalWithRelations,
    viewerId?: string,
  ): Promise<ProposalWithPayment> {
    const withPayment = await this.attachPayment(proposal);
    return { ...withPayment, ...this.computeActions(proposal, viewerId) };
  }

  static async createProposal(
    partnerId: string,
    data: CreateProposalDto,
  ): Promise<PartnershipProposal> {
    const hasEvent = !!data.targetEventId;
    const hasVenue = !!data.targetVenueId;

    if (!(hasEvent !== hasVenue)) {
      throw badRequest(
        "A Partnership Proposal must target exactly one Event or Venue.",
      );
    }

    if (hasEvent) {
      const event = await prisma.event.findUnique({
        where: { id: data.targetEventId! },
      });
      if (!event) throw notFound("Target Event");
    } else {
      const venue = await prisma.venue.findUnique({
        where: { id: data.targetVenueId! },
      });
      if (!venue) throw notFound("Target Venue");
    }

    // Answering an Event Foxer's funding request (api#537 phase 4): the
    // proposal goes to that request's Event, while the request is open.
    const fundingRequest = data.fundingRequestId
      ? await FundingRequestRepo.findById(data.fundingRequestId)
      : null;
    if (data.fundingRequestId) {
      if (!fundingRequest) throw notFound("Funding request");
      if (fundingRequest.status === FundingRequestStatus.closed) {
        throw badRequest("This funding request is closed.");
      }
      if (data.targetEventId !== fundingRequest.eventId) {
        throw badRequest(
          "A proposal answering a funding request must target that request's Event.",
        );
      }
    }

    const proposal = await prisma.partnershipProposal.create({
      data: {
        partnerId,
        targetEventId: data.targetEventId,
        targetVenueId: data.targetVenueId,
        partnershipType: data.partnershipType,
        title: data.title,
        description: data.description,
        proposedAmount: data.proposedAmount,
        revenueSharePercent:
          data.partnershipType === PartnershipType.investment
            ? data.revenueSharePercent
            : undefined,
        fundingRequestId: fundingRequest?.id,
        proposedContribution: data.proposedContribution,
        proposedBenefits: data.proposedBenefits,
      },
    });

    if (fundingRequest) {
      await FundingRequestRepo.markAnswered(fundingRequest.id);
      await NotificationService.create({
        userId: fundingRequest.requesterId,
        type: "funding_request_answered",
        title: "An Investor answered your funding request",
        message: `You have a new proposal for ${fundingRequest.event.name}: "${proposal.title}".`,
        metadata: {
          fundingRequestId: fundingRequest.id,
          proposalId: proposal.id,
          // The proposal itself is under Partnerships, incoming (web).
          link: "/creator-dashboard/partnerships",
        },
      });
    }

    return proposal;
  }

  /**
   * Who may see a proposal: the Partner who sent it, and the owner of what it
   * targets (the Event's organizer or the Venue's mayor). The same people the
   * accept/reject/withdraw paths and `computeActions` already recognise.
   */
  private static visibleTo(
    viewerId: string,
  ): Prisma.PartnershipProposalWhereInput {
    return {
      OR: [
        { partnerId: viewerId },
        { targetVenue: { mayorId: viewerId } },
        { targetEvent: { organizerId: viewerId } },
      ],
    };
  }

  static async getProposal(
    id: string,
    viewerId: string,
  ): Promise<ProposalWithPayment> {
    // A proposal the viewer isn't party to answers the same as one that
    // doesn't exist, so ids can't be probed.
    const proposal = await prisma.partnershipProposal.findFirst({
      where: { AND: [{ id }, this.visibleTo(viewerId)] },
      include: { targetEvent: true, targetVenue: true },
    });
    if (!proposal) throw notFound("Proposal");
    return this.attachViewerFields(proposal, viewerId);
  }

  /**
   * The viewer's proposals: ones they sent and ones aimed at what they own.
   * The optional filters narrow that set; they can never widen it.
   */
  static async listProposals(
    params: {
      partnerId?: string;
      targetEventId?: string;
      targetVenueId?: string;
    },
    viewerId: string,
  ): Promise<ProposalWithPayment[]> {
    const proposals = await prisma.partnershipProposal.findMany({
      where: { AND: [params, this.visibleTo(viewerId)] },
      orderBy: { createdAt: "desc" },
      include: { targetEvent: true, targetVenue: true },
    });
    return Promise.all(
      proposals.map((p) => this.attachViewerFields(p, viewerId)),
    );
  }

  static async acceptProposal(
    id: string,
    caller: AuthenticatedUser,
  ): Promise<PartnershipProposal> {
    return prisma.$transaction(async (tx) => {
      const proposal = await tx.partnershipProposal.findUnique({
        where: { id },
      });

      if (!proposal) throw notFound("Proposal");
      if (proposal.status !== PartnershipProposalStatus.pending) {
        throw badRequest(
          `Cannot accept a proposal that is ${proposal.status}.`,
        );
      }

      if (proposal.partnerId === caller.userId) {
        throw badRequest("A Partner cannot accept their own proposal.");
      }

      // Verify ownership
      if (proposal.targetEventId) {
        const event = await tx.event.findUnique({
          where: { id: proposal.targetEventId },
        });
        if (!event || event.organizerId !== caller.userId) {
          throw forbidden(
            "Unauthorized: Only the Event organizer can accept this proposal.",
          );
        }
      } else if (proposal.targetVenueId) {
        const venue = await tx.venue.findUnique({
          where: { id: proposal.targetVenueId },
        });
        // Checking VenueFoxer rights
        if (!venue || venue.mayorId !== caller.userId) {
          throw forbidden(
            "Unauthorized: Only the Venue owner can accept this proposal.",
          );
        }
      }

      // If it's an investment, create PartnerInvestment record conditionally.
      // The owner accepting the proposal is their consent to its revenue share
      // (api#537), so the investment starts accepted and pays from then on.
      if (proposal.partnershipType === PartnershipType.investment) {
        const acceptedAt = new Date();
        const target = proposal.targetVenueId
          ? { targetVenueId: proposal.targetVenueId }
          : proposal.targetEventId
            ? { targetEventId: proposal.targetEventId }
            : null;
        if (!target) throw badRequest("Investment proposal has no target.");

        const investment = await tx.partnerInvestment.create({
          data: {
            partnerId: proposal.partnerId,
            type: "financial_capital",
            title: `Investment: ${proposal.title}`,
            description: proposal.description,
            monetaryValue: proposal.proposedAmount || 0,
            revenueSharePercent: proposal.revenueSharePercent,
            targetEventId: proposal.targetEventId,
            targetVenueId: proposal.targetVenueId,
            ownerAcceptedAt: null,
            ownerAcceptedById: null,
            status: "active",
          },
        });

        const percent = proposal.revenueSharePercent ?? 0;
        const { accepted, inForce } = await InvestmentRepo.acceptWithinLimit(
          investment.id,
          caller.userId,
          acceptedAt,
          target,
          percent,
          tx,
        );
        if (!accepted) {
          throw new AppError(
            `Accepting this ${percent}% share would bring the revenue shares on this ${proposal.targetVenueId ? "venue" : "event"} to ${+(inForce + percent).toFixed(2)}%. Shares already in force total ${+inForce.toFixed(2)}%, so at most ${+Math.max(0, 100 - inForce).toFixed(2)}% can be accepted.`,
            409,
            "REVENUE_SHARE_LIMIT",
          );
        }
      }

      const updatedProposal = await tx.partnershipProposal.update({
        where: { id },
        data: { status: PartnershipProposalStatus.accepted },
      });
      return updatedProposal;
    });
  }

  static async rejectProposal(
    id: string,
    caller: AuthenticatedUser,
  ): Promise<PartnershipProposal> {
    const proposal = await prisma.partnershipProposal.findUnique({
      where: { id },
    });
    if (!proposal) throw notFound("Proposal");

    if (proposal.status !== PartnershipProposalStatus.pending) {
      throw badRequest(`Cannot reject a proposal that is ${proposal.status}.`);
    }

    if (proposal.targetEventId) {
      const event = await prisma.event.findUnique({
        where: { id: proposal.targetEventId },
      });
      if (!event || event.organizerId !== caller.userId) {
        throw forbidden(
          "Unauthorized: Only the Event organizer can reject this proposal.",
        );
      }
    } else if (proposal.targetVenueId) {
      const venue = await prisma.venue.findUnique({
        where: { id: proposal.targetVenueId },
      });
      if (!venue || venue.mayorId !== caller.userId) {
        throw forbidden(
          "Unauthorized: Only the Venue owner can reject this proposal.",
        );
      }
    }

    return prisma.partnershipProposal.update({
      where: { id },
      data: { status: PartnershipProposalStatus.rejected },
    });
  }

  static async withdrawProposal(
    id: string,
    partnerId: string,
  ): Promise<PartnershipProposal> {
    const proposal = await prisma.partnershipProposal.findUnique({
      where: { id },
    });
    if (!proposal) throw notFound("Proposal");

    if (proposal.partnerId !== partnerId) {
      throw forbidden(
        "Unauthorized: Only the proposing Partner can withdraw this proposal.",
      );
    }

    if (proposal.status !== PartnershipProposalStatus.pending) {
      throw badRequest(
        `Cannot withdraw a proposal that is ${proposal.status}.`,
      );
    }

    return prisma.partnershipProposal.update({
      where: { id },
      data: { status: PartnershipProposalStatus.withdrawn },
    });
  }
}
