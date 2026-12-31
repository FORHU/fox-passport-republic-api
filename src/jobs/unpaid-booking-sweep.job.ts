import cron from "node-cron";
import AssetBookingSvc from "../modules/asset-booking/asset-booking.service";
import PaymentSvc from "../modules/payment/payment.service";
import ServiceBookingSvc from "../modules/service-booking/service-booking.service";

const BATCH = 100;

/**
 * Every 5 minutes: cancel bookings whose time to pay ran out, so their dates
 * are free again, and tell the booker and the guests (api#863). The sweep also
 * runs on booking and payment reads; this makes it happen without one. Which
 * bookings it holds back (Suppliers or a public agreement still answering) is
 * decided in PaymentRepo.cancelExpiredPayments. Gear and service bookings have
 * no payment until they are paid, so each has its own sweep.
 */
export function scheduleUnpaidBookingSweep() {
  cron.schedule("*/5 * * * *", () => {
    PaymentSvc.sweepExpiredPayments().catch((e) =>
      console.error("Unpaid booking sweep failed", e),
    );
    AssetBookingSvc.lapseUnpaid(new Date(), BATCH).catch((e) =>
      console.error("Unpaid gear booking sweep failed", e),
    );
    ServiceBookingSvc.lapseUnpaid(new Date(), BATCH).catch((e) =>
      console.error("Unpaid service booking sweep failed", e),
    );
  });
}
