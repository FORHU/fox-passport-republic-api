-- api#577: when a public event turns private, the people who joined are asked
-- whether they still go. Additive; both columns stay null for everyone else.
--
-- askedToStayAt: when this joined guest was asked (once; turning the event
--   public and private again doesn't ask them a second time).
-- staysAfterPrivate: their answer: true = still going; null = no answer yet,
--   which keeps their place. Leaving removes the row, so there is no false.
ALTER TABLE "booking_attendees" ADD COLUMN "askedToStayAt" TIMESTAMP(3);
ALTER TABLE "booking_attendees" ADD COLUMN "staysAfterPrivate" BOOLEAN;

-- Down (if it has to be undone):
--   ALTER TABLE "booking_attendees" DROP COLUMN "staysAfterPrivate";
--   ALTER TABLE "booking_attendees" DROP COLUMN "askedToStayAt";
