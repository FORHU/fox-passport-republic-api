import UsersRepo from "./users.repository";
import { RoleType, SystemRole } from "@prisma/client";
import { toRoleTypes } from "../../utils/enums";
import { hashPassword } from "../../utils/password";
import { userCache } from "../../utils/cache-namespaces";
import { fingerprint } from "../../utils/cache.util";
import AdminSvc from "../admin/admin.service";
import { revokeAllSessions } from "../auth/sessions.service";
import ProviderSpecialtySvc from "./provider-specialty.service";

/**
 * Two minutes.
 *
 * The reads below are the public, shared ones - listings and profiles, the
 * same answer for every caller - and they are the expensive kind: the foxer
 * listing filters on role, specialization, city and price, and the citizen
 * profile pulls a passport, badges, stamps, listings and posts.
 */
const USER_TTL = 120;
import { isOnline } from "../../infrastructure/socket/presence";
import VenueSvc from "../venue/venue.service";
import PlaceSvc from "../place/place.service";

export default class UsersSvc {
  static async getPresence(userId: string) {
    const online = isOnline(userId);
    const lastActiveAt = online
      ? null
      : await UsersRepo.getLastActiveAt(userId);
    return { online, lastActiveAt };
  }

  // GET ALL USERS (optionally filtered by roleType, paginated, optionally searched)
  static async getAllUsers(
    roleTypes?: string[],
    page = 1,
    limit = 20,
    search?: string,
  ) {
    return userCache.cached(
      `all:${fingerprint({ roleTypes, page, limit, search })}`,
      USER_TTL,
      () =>
        UsersRepo.getAllUsers(
          roleTypes as RoleType[] | undefined,
          page,
          limit,
          search,
        ),
    );
  }

  // GET FOXERS (public listing, optionally filtered by roleType, specialization, city)
  // roleType may be a single value or a comma-separated list (e.g. "providerFoxer,venueFoxer");
  // retired supply roles map to providerFoxer and unknown values are dropped.
  static async getFoxers(
    limit = 9,
    page = 1,
    roleType?: string,
    specialization?: string,
    city?: string,
    maxPrice?: number,
    search?: string,
  ) {
    const roleTypes = roleType
      ? toRoleTypes(roleType.split(",").map((r) => r.trim()))
      : undefined;
    return userCache.cached(
      `foxers:${fingerprint({ limit, page, roleTypes, specialization, city, maxPrice, search })}`,
      USER_TTL,
      async () => {
        const result = await UsersRepo.findFoxers(
          limit,
          page,
          roleTypes,
          specialization,
          city,
          maxPrice,
          search,
        );
        return {
          ...result,
          foxers: await ProviderSpecialtySvc.attach(result.foxers),
        };
      },
    );
  }

  // GET SINGLE FOXER BY ID (public profile with services)
  static async getFoxerById(id: string) {
    // The `throw` stays outside: `cached` stores a resolved value, so a
    // missing foxer has to keep failing after the entry is warm.
    const foxer = await userCache.cached(`foxer:${id}`, USER_TTL, async () => {
      const found = await UsersRepo.findFoxerById(id);
      return found ? (await ProviderSpecialtySvc.attach([found]))[0] : found;
    });
    if (!foxer) throw new Error("Foxer not found");
    return foxer;
  }

  // GET PUBLIC PROFILE (Citizen profile with passport, badges, stamps, listings, and posts)
  /**
   * A citizen's public profile. Anyone may read it, signed in or not, and it
   * can be indexed, so venue stamps (the events they attended) show the venue
   * and city only: with the event's name, date, photo and free-text location
   * they read as a dated record of where the person was. Those stay visible to
   * the person themselves.
   */
  static async getPublicProfile(idOrUsername: string, viewerId?: string) {
    const cached = await userCache.cached(
      `publicProfile:${idOrUsername}`,
      USER_TTL,
      () => UsersRepo.findPublicCitizenProfile(idOrUsername),
    );
    if (!cached) throw new Error("Citizen profile not found");

    // Posts depend on who is looking (visibility, their own reactions), so
    // they are loaded per request, outside the per-profile cache (api#427).
    const { posts, count } = await UsersRepo.findProfilePosts(
      cached.id,
      viewerId,
    );
    const profile = {
      ...cached,
      posts,
      _count: { ...cached._count, posts: count },
    };
    if (viewerId === profile.id || !profile.passport) return profile;

    return {
      ...profile,
      passport: {
        ...profile.passport,
        // Built from what others may see, not by removing what they may
        // not: `createdAt` dates the stamp as surely as `eventDate`, and a
        // field added to the query later stays private by default.
        // The location snapshot is where, not when: a Place stamp has no
        // venue, and a Place's name and city are public (api#519, api#622).
        // Its address, `placeId` and the event stay private.
        stamps: profile.passport.stamps.map(
          ({
            id,
            venueId,
            venue,
            locationType,
            locationName,
            locationCity,
          }) => ({
            id,
            venueId,
            venue,
            locationType,
            locationName,
            locationCity,
          }),
        ),
      },
    };
  }

  /**
   * Deliberately not cached.
   *
   * It is a primary-key lookup - cheap, and not the kind of read this layer is
   * for - and it is the *hot* one: `updateUser`, `deleteUser` and
   * `getFoxerStats` all call it as an existence check before writing. Caching
   * it would put a stale row in front of the checks that guard writes, to save
   * an indexed lookup.
   */
  static async getUserById(id: string, opts: { full?: boolean } = {}) {
    const user = await UsersRepo.findUserById(id);
    if (!user) {
      throw new Error("User not found");
    }
    if (opts.full) return user;
    // Someone else's record: no email, system role or verification status
    // (api#681, audit SEC-05).
    const {
      email: _email,
      systemRole: _systemRole,
      isEmailVerified: _isEmailVerified,
      ...publicFields
    } = user;
    return publicFields;
  }

  // CREATE USER
  static async createUser(data: {
    email: string;
    username: string;
    password: string;
    name: string;
    role?: SystemRole;
  }) {
    const existingUser = await UsersRepo.getUserByEmail(data.email);
    if (existingUser) throw new Error("Email already exists");

    const hashedPassword = await hashPassword(data.password);

    return UsersRepo.createUser({
      ...data,
      password: hashedPassword,
    });
  }

  // ✅ UPDATE
  static async updateUser(
    id: string,
    data: Partial<{
      email: string;
      username: string;
      password: string;
      systemRole: SystemRole;
      name: string;
      isActive: boolean;
    }>,
  ) {
    const user = await UsersRepo.findUserById(id);
    if (!user) throw new Error("User not found");

    const changesPassword = Boolean(data.password);
    if (data.password) {
      data.password = await hashPassword(data.password);
    }

    const updated = await UsersRepo.updateUser(id, data);
    // As a password reset does (`revokeSessionsOnPasswordReset`): whoever
    // held the old password is signed out everywhere.
    if (changesPassword) await revokeAllSessions(id);
    return updated;
  }

  // FOXER STATS
  static async getFoxerStats(userId: string) {
    const user = await UsersRepo.findUserById(userId);
    if (!user) throw new Error("User not found");
    // Four aggregates over bookings and revenue - the most expensive read in
    // this module.
    return userCache.cached(`foxerStats:${userId}`, USER_TTL, () =>
      UsersRepo.getFoxerStats(userId),
    );
  }

  // DELETE
  static async deleteUser(
    id: string,
    actor?: { userId: string; email: string },
    reason?: string,
  ) {
    if (actor) {
      return AdminSvc.deleteUser(actor, id, reason);
    }
    const user = await UsersRepo.findUserById(id);
    if (!user) throw new Error("User not found");
    // Their venues go with them, unless something still uses one (api#482).
    await VenueSvc.assertOwnerDeletable(id);
    await PlaceSvc.assertCreatorDeletable(id);

    return UsersRepo.deleteUser(id);
  }
}
