import { prisma } from "../../utils/prisma";
import { packageEditLink } from "../../utils/notification-links";
import NotificationSvc from "../notifications/user-notification.service";
import type { PackagePriceTooLowError } from "../pricing/package-price";

const TYPE = "PACKAGE_REPRICE_REQUIRED";
/** One notice per package in this time, however often someone tries to book. */
const QUIET_MS = 24 * 3_600_000;

export default class PackageRepriceNoticeSvc {
  /**
   * Tells an Event Foxer that someone couldn't book their package because its
   * price doesn't cover its Suppliers and fees (api#858), with both amounts,
   * so they know what to charge. Never throws: the booking is refused either
   * way, and with its own reason.
   */
  static async tellOwner(
    template: { id: string; name: string; ownerId: string },
    e: PackagePriceTooLowError,
    startAt: Date,
    endAt: Date,
  ): Promise<void> {
    try {
      const recent = await prisma.notification.count({
        where: {
          userId: template.ownerId,
          type: TYPE,
          createdAt: { gte: new Date(Date.now() - QUIET_MS) },
          metadata: { path: ["templateId"], equals: template.id },
        },
      });
      if (recent > 0) return;
      const day = (d: Date) =>
        d.toLocaleDateString("en-US", {
          timeZone: "Asia/Manila",
          month: "short",
          day: "numeric",
          year: "numeric",
        });
      await NotificationSvc.create({
        userId: template.ownerId,
        type: TYPE,
        title: "Your package needs a new price",
        message: `Someone tried to book ${template.name} for ${day(startAt)} to ${day(endAt)}. It would sell for PHP ${e.sellingPrice.toFixed(2)}, but its Suppliers and fees come to PHP ${e.cost.toFixed(2)}, so it can't be booked. Raise its price to take bookings like this.`,
        metadata: {
          templateId: template.id,
          link: packageEditLink(template.id),
        },
      });
    } catch (err) {
      console.error(`Reprice notice for package ${template.id} failed`, err);
    }
  }
}
