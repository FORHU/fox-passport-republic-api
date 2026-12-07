import { FundingNeed, FundingRequestStatus } from "@prisma/client";
import FundingRequestRepo from "./funding-request.repository";
import { can } from "../../types/permissions";
import { AuthenticatedUser } from "../../types/auth";
import { badRequest, conflict, forbidden, notFound } from "../../utils/errors";

export interface CreateFundingRequestDTO {
  eventId: string;
  purpose: string;
  needs: FundingNeed;
  amountNeeded?: number;
  servicesNeeded?: string[];
}

const asksForFunds = (n: FundingNeed) => n !== FundingNeed.services;
const asksForServices = (n: FundingNeed) => n !== FundingNeed.funds;

/**
 * Funding requests (api#537 phase 4): an Event Foxer asks every Investor for
 * funds or services for one of their upcoming Events. Investors answer with a
 * PartnershipProposal that names the request (see PartnershipSvc).
 */
export default class FundingRequestSvc {
  static async create(requesterId: string, data: CreateFundingRequestDTO) {
    const event = await FundingRequestRepo.findEvent(data.eventId);
    if (!event) throw notFound("Event");
    if (event.organizerId !== requesterId) {
      throw forbidden("You can ask for funding only for your own Events.");
    }
    if (event.startAt <= new Date()) {
      throw badRequest("This Event has already started.");
    }
    if (asksForFunds(data.needs) && !(Number(data.amountNeeded) > 0)) {
      throw badRequest("Enter how much money you need.");
    }
    const services = [
      ...new Set(
        (data.servicesNeeded ?? []).map((s) => s.trim()).filter(Boolean),
      ),
    ];
    if (asksForServices(data.needs) && services.length === 0) {
      throw badRequest("Choose at least one service you need.");
    }

    return FundingRequestRepo.create({
      requesterId,
      eventId: data.eventId,
      purpose: data.purpose,
      needs: data.needs,
      amountNeeded: asksForFunds(data.needs) ? data.amountNeeded : undefined,
      servicesNeeded: asksForServices(data.needs) ? services : [],
    });
  }

  /** Every request still taking answers. Investors only (route guard). */
  static async listOpen(params: { limit?: number; page?: number }) {
    const limit = Math.min(Math.max(params.limit ?? 20, 1), 50);
    const page = Math.max(params.page ?? 1, 1);
    const [items, total] = await FundingRequestRepo.findOpen({
      limit,
      page,
      now: new Date(),
    });
    return { items, total, page, limit };
  }

  static listMine(requesterId: string) {
    return FundingRequestRepo.findByRequester(requesterId);
  }

  /** The Event Foxer who asked, or any Investor, can open one. */
  static async get(id: string, viewer: AuthenticatedUser) {
    const request = await FundingRequestRepo.findById(id);
    if (!request) throw notFound("Funding request");
    if (
      request.requesterId !== viewer.userId &&
      !can(viewer, "partnership:propose")
    ) {
      throw notFound("Funding request");
    }
    return request;
  }

  static async close(id: string, requesterId: string) {
    const request = await FundingRequestRepo.findById(id);
    if (!request) throw notFound("Funding request");
    if (request.requesterId !== requesterId) {
      throw forbidden("Only the Event Foxer who asked can close this request.");
    }
    if (request.status === FundingRequestStatus.closed) {
      throw conflict("This request is already closed.");
    }
    const changed = await FundingRequestRepo.closeIfOpen(id, new Date());
    if (!changed) throw conflict("This request is already closed.");
    return FundingRequestRepo.findById(id);
  }
}
