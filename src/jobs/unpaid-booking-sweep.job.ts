import cron from "node-cron";
import PaymentSvc from "../modules/payment/payment.service";

/**
 * Every 5 minutes: cancel bookings whose time to pay ran out, so their dates
 * are free again, and tell the booker and the guests (api#863). The sweep also
 * runs on booking and payment reads; this makes it happen without one. Which
 * bookings it holds back (Suppliers or a public agreement still answering) is
 * decided in PaymentRepo.cancelExpiredPayments.
 */
export function scheduleUnpaidBookingSweep() {
  cron.schedule("*/5 * * * *", () => {
    PaymentSvc.sweepExpiredPayments().catch((e) =>
      console.error("Unpaid booking sweep failed", e),
    );
  });
}
