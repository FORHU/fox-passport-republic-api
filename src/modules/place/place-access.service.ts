import { can } from "../../types/permissions";
import { forbidden, notFound } from "../../utils/errors";
import { recordAudit, recordAuditOrRefuse } from "../audit/audit.service";
import { eventAccessFrom, type PlaceEventAccess } from "./place-access";
import PlaceAccessRepo from "./place-access.repository";
import PlaceRepo from "./place.repository";
import {
  placeForViewer,
  type FullPlace,
  type PlaceViewer,
  type PublicPlace,
} from "./place-view";

/** How long an admin's look at one address lasts. It is never extended. */
export const ADDRESS_GRANT_MS = 60 * 60 * 1000;

/** Where an admin read an address, for the audit record. */
type AddressRead = {
  from: "place" | "event" | "location_history";
  eventId?: string;
};

/**
 * The one answer to "may this person see this private Place's address?"
 * (api#840). `place-access.ts` holds the rule for people taking part; this
 * loads what it reads, and keeps the admins' grants.
 */
export default class PlaceAccessSvc {
  /** Each event's Place and the viewer's live part in it, by event id. */
  static async forEvents(
    viewer: PlaceViewer | null | undefined,
    eventIds: string[],
    now: Date = new Date(),
  ) {
    const ids = [...new Set(eventIds)];
    const rows = ids.length
      ? await PlaceAccessRepo.findEvents(ids, viewer?.userId ?? "")
      : [];
    return new Map(
      rows.map((r) => [
        r.id,
        {
          place: r.place,
          access: (viewer?.userId
            ? eventAccessFrom(r.facts, now)
            : {}) as PlaceEventAccess,
        },
      ]),
    );
  }

  /**
   * The Places these events are held at, each as `viewer` may see it, for
   * responses that carry more than the Place (tickets, invitations, public
   * events). An admin's grant is not looked at here: those are used only where
   * an admin asks for the address itself.
   */
  static async placesOf(
    viewer: PlaceViewer | null | undefined,
    eventIds: string[],
  ): Promise<Map<string, PublicPlace | FullPlace>> {
    const shown = new Map<string, PublicPlace | FullPlace>();
    for (const [id, { place, access }] of await this.forEvents(
      viewer,
      eventIds,
    )) {
      if (place) shown.set(id, placeForViewer(viewer, place, access));
    }
    return shown;
  }

  /** The street address of an event's Place for `viewer`, else null. */
  static async addressOf(
    viewer: PlaceViewer | null | undefined,
    eventId: string,
  ): Promise<string | null> {
    const place = (await this.placesOf(viewer, [eventId])).get(eventId);
    return place && "addressLine" in place ? place.addressLine : null;
  }

  /**
   * Lets one admin read one Place's address for an hour, for a purpose they
   * state. The role is read from the database, not the session. The grant and
   * its audit record are written together or not at all; being refused is
   * recorded too.
   */
  static async grant(
    viewer: PlaceViewer,
    placeId: string,
    input: { purpose: string; reference: string },
    now: Date = new Date(),
  ) {
    const adminId = viewer.userId!;
    const entry = {
      actorId: adminId,
      actorEmail: viewer.email ?? "",
      action: "place.address.grant",
      targetId: placeId,
    };
    const role = await PlaceAccessRepo.findSystemRole(adminId);
    if (!can(role, "places:reveal-address")) {
      await recordAudit({
        ...entry,
        outcome: "refused",
        metadata: { reason: "not_allowed", systemRole: role },
      });
      throw forbidden("Only an administrator can open a private address.");
    }
    if (!(await PlaceRepo.findById(placeId))) throw notFound("Place");
    return PlaceAccessRepo.transaction(async (tx) => {
      const grant = await PlaceAccessRepo.createGrant(
        {
          placeId,
          adminId,
          ...input,
          createdAt: now,
          expiresAt: new Date(now.getTime() + ADDRESS_GRANT_MS),
        },
        tx,
      );
      await recordAuditOrRefuse(
        {
          ...entry,
          outcome: "allowed",
          metadata: {
            grantId: grant.id,
            ...input,
            expiresAt: grant.expiresAt.toISOString(),
          },
        },
        tx,
      );
      return grant;
    });
  }

  /**
   * Whether `viewer` holds a live grant on this Place, recording the read. If
   * it can't be recorded this throws, so the address is never sent unrecorded.
   */
  static async openWithGrant(
    viewer: PlaceViewer,
    placeId: string,
    read: AddressRead,
    now: Date = new Date(),
  ): Promise<boolean> {
    if (!viewer.userId || !can(viewer, "places:reveal-address")) return false;
    const grant = await PlaceAccessRepo.findLiveGrant(
      viewer.userId,
      placeId,
      now,
    );
    // The role as it is now: a session may be older than its removal.
    if (!grant || !can(grant.admin.systemRole, "places:reveal-address")) {
      return false;
    }
    await recordAuditOrRefuse({
      actorId: viewer.userId,
      actorEmail: viewer.email ?? "",
      action: "place.address.view",
      targetId: placeId,
      outcome: "allowed",
      metadata: { grantId: grant.id, reference: grant.reference, ...read },
    });
    return true;
  }
}
