-- api#579: every passport stamp is the one fox stamp, drawn by the apps from
-- its location name and date. New stamps store no image; this clears the
-- identicon links (api.dicebear.com, an outside service) older stamps kept.
-- Down: nothing to restore; the apps no longer read passport_stamps.imageUrl.
UPDATE "passport_stamps" SET "imageUrl" = NULL WHERE "imageUrl" LIKE 'https://api.dicebear.com/%';
