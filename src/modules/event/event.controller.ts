import { sendServerError } from "../../utils/errors";
import { Request, Response } from "express";
import EventSvc from "./event.service";
import { can } from "../../types/permissions";

export default class EventCtrl {
  // List events. Currently only serves "events I organize" — used by the
  // Republic Feed compose flow (event_announcement post type needs a real
  // Event id, not an EventTemplate id) and the host dashboard.
  static async getEvents(req: Request, res: Response) {
    try {
      const { organizerId, page, limit } = req.query;
      if (!organizerId) {
        return res.status(400).json({ message: "organizerId is required" });
      }
      // Only your own events, unless you can read every booking (api#681).
      if (
        String(organizerId) !== req.user!.userId &&
        !can(req.user!, "bookings:read:all")
      ) {
        return res
          .status(403)
          .json({ message: "You can only list your own events" });
      }

      const pageNum = page ? Math.max(1, Number(page)) : 1;
      const take = limit ? Math.min(Number(limit), 50) : 20;

      const { events, total } = await EventSvc.getEventsByOrganizer(
        String(organizerId),
        pageNum,
        take,
      );

      return res.status(200).json({ events, total });
    } catch (e: unknown) {
      return sendServerError(res, e);
    }
  }
}
