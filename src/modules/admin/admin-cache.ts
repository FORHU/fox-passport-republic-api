import { invalidate, versionedCache } from "../../utils/cache.util";

/**
 * The admin console's caches, in one place so both the admin decisions
 * (`AdminSvc.invalidateQueues`) and the user-side "the queue changed"
 * announcement (`announceAdminQueueChanged`) retire the same entries.
 */
export const ADMIN_CACHE_KEYS = {
  stats: "admin:stats",
} as const;

/** Every paginated admin queue. Retired wholesale by `invalidateAdminQueues`. */
export const adminCache = versionedCache("admin");

/** Drops every admin queue page and the stats. */
export async function invalidateAdminQueues(): Promise<void> {
  // One `INCR` for every queue, every page and every status, instead of a
  // list that had to be kept in step with the key builders by hand. `stats`
  // is still named, because there is one of it.
  await Promise.all([
    invalidate(ADMIN_CACHE_KEYS.stats),
    adminCache.invalidateAll(),
  ]);
}
