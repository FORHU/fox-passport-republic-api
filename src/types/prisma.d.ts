import { Prisma } from "@prisma/client";

export type EventWithRelations = Prisma.EventGetPayload<{
  include: {
    host: { select: { id: true; name: true } };
    template: true;
    assetTransactions: { include: { asset: true } };
    serviceTransactions: { include: { service: true } };
    venueTransactions: { include: { venue: true } };
  };
}>;

export type BookingWithRelations = Prisma.BookingGetPayload<{
  include: {
    event: {
      include: {
        host: { select: { id: true; name: true; imgId: true } };
      };
    };
    user: { select: { id: true; name: true; email: true } };
    // The client omits the invitation token hash (utils/prisma.ts).
    attendees: {
      omit: { invitationTokenHash: true };
      include: {
        invitedBy: { select: { id: true; name: true } };
      };
    };
    assetTransactions: {
      include: {
        asset: { select: { name: true } };
      };
    };
    serviceTransactions: {
      include: {
        service: { select: { name: true } };
      };
    };
    venueTransactions: {
      include: {
        venue: true;
      };
    };
  };
}>;

export type BookingAttendeeWithRelations = Prisma.BookingAttendeeGetPayload<{
  include: {
    booking: true;
  };
}>;
