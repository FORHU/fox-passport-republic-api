-- Private Place addresses (api#840).

-- One admin's 60-minute, audited look at one Place's address.
CREATE TABLE "place_address_grants" (
    "id" TEXT NOT NULL,
    "placeId" TEXT NOT NULL,
    "adminId" TEXT NOT NULL,
    "purpose" TEXT NOT NULL,
    "reference" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "place_address_grants_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "place_address_grants_adminId_placeId_expiresAt_idx"
    ON "place_address_grants"("adminId", "placeId", "expiresAt");

ALTER TABLE "place_address_grants"
    ADD CONSTRAINT "place_address_grants_placeId_fkey"
    FOREIGN KEY ("placeId") REFERENCES "places"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "place_address_grants"
    ADD CONSTRAINT "place_address_grants_adminId_fkey"
    FOREIGN KEY ("adminId") REFERENCES "users"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

-- A package's own map pin is public. On a package held at a private Place it
-- can mark that Place exactly, so it is removed; the Place keeps its own
-- coordinates, and the package keeps its target city.
UPDATE "event_templates"
SET "lat" = NULL, "lng" = NULL
WHERE "placeId" IS NOT NULL
  AND ("lat" IS NOT NULL OR "lng" IS NOT NULL);
