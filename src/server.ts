import { createServer } from "http";
import app from "./app";
import { PORT } from "./config";
import { initSocketServer } from "./infrastructure/socket/socket.server";
import { registerSocketGateway } from "./infrastructure/socket/socket.gateway";
import { scheduleBookingReminders } from "./jobs/booking-reminders.job";
import { scheduleConfirmationDeadlineSweep } from "./jobs/confirmation-deadline-sweep.job";
import { scheduleUnattendedEventsSweep } from "./jobs/unattended-events.job";
import { scheduleVoucherReturn } from "./jobs/voucher-return.job";
import { schedulePerkReturn } from "./jobs/perk-return.job";
import { scheduleInvestmentShareEnd } from "./jobs/investment-share-end.job";
import { scheduleMilestoneSweep } from "./jobs/milestone-sweep.job";
import { schedulePackageRequestSweep } from "./jobs/package-request-sweep.job";
import { scheduleMatchRequestSweep } from "./jobs/match-request-sweep.job";
import { scheduleVoiceRequestExpiry } from "./jobs/voice-request-expiry.job";
import { scheduleFeedResurfacingPrune } from "./jobs/feed-resurfacing-prune.job";
import { schedulePublicAgreementSweep } from "./jobs/public-agreement-sweep.job";
import { scheduleEmailOutbox } from "./jobs/email-outbox.job";
import { scheduleEventChatSweep } from "./jobs/event-chat.job";
import { scheduleRefundSweep } from "./jobs/refund-sweep.job";
import { schedulePayoutSweep } from "./jobs/payout-sweep.job";
import { scheduleStripeLedgerImport } from "./jobs/stripe-ledger.job";
import { scheduleBookingChangeSweep } from "./jobs/booking-change-sweep.job";
import { scheduleUnpaidBookingSweep } from "./jobs/unpaid-booking-sweep.job";
import { scheduleWaitlistHoldSweep } from "./jobs/waitlist-hold.job";
import { scheduleAgreementExpiry } from "./jobs/agreement-expiry.job";
import { scheduleItemBookingCompletion } from "./jobs/item-booking-completion.job";

const httpServer = createServer(app);

const io = initSocketServer(httpServer);
registerSocketGateway(io);

// Depends on the socket server above: notifications created by the sweep are
// pushed over it, so scheduling this any earlier would emit into a void.
scheduleBookingReminders();
scheduleConfirmationDeadlineSweep();
scheduleUnattendedEventsSweep();
scheduleVoucherReturn();
schedulePerkReturn();
scheduleInvestmentShareEnd();
scheduleMilestoneSweep();
schedulePackageRequestSweep();
scheduleMatchRequestSweep();
scheduleVoiceRequestExpiry();
scheduleFeedResurfacingPrune();
schedulePublicAgreementSweep();
scheduleEmailOutbox();
scheduleEventChatSweep();
scheduleRefundSweep();
schedulePayoutSweep();
scheduleStripeLedgerImport();
scheduleBookingChangeSweep();
scheduleUnpaidBookingSweep();
scheduleWaitlistHoldSweep();
scheduleAgreementExpiry();
scheduleItemBookingCompletion();

httpServer.listen(PORT, () => {
  console.log(`🚀 Server is running on http://localhost:${PORT}`);
});
