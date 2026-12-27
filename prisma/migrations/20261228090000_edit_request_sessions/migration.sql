-- api#910: a change request can name a service booking's new sessions.
ALTER TABLE "booking_edit_requests" ADD COLUMN "proposedSessions" JSONB;
