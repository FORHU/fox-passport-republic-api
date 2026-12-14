import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "../src/utils/prisma";
import FavoriteSvc from "../src/modules/favorite/favorite.service";

/**
 * Epic api#454 against the real database: any number of favourites, one row
 * per item however many adds race, and a favourite only its owner can delete.
 */

describe("Favorites", () => {
  const runId = Math.random().toString(36).substring(7);
  const ids: Record<string, string> = {};
  const foxers: string[] = [];

  beforeAll(async () => {
    for (const key of ["owner", "other"]) {
      const u = await prisma.user.create({
        data: {
          email: `fav_${key}_${runId}@test.com`,
          username: `fav_${key}_${runId}`,
          password: "pw",
          roleType: [],
          name: `Fav ${key}`,
        },
      });
      ids[key] = u.id;
    }
    for (let i = 0; i < 5; i++) {
      const u = await prisma.user.create({
        data: {
          email: `fav_fox${i}_${runId}@test.com`,
          username: `fav_fox${i}_${runId}`,
          password: "pw",
          roleType: [],
          name: `Foxer ${i}`,
        },
      });
      foxers.push(u.id);
    }
  });

  afterAll(async () => {
    await prisma.user.deleteMany({
      where: { id: { in: [...Object.values(ids), ...foxers] } },
    });
  });

  it("keeps more than three favourites (app#416)", async () => {
    for (const id of foxers) {
      await FavoriteSvc.addFavorite(ids.owner, id, "foxer");
    }

    const list = await FavoriteSvc.getUserFavorites(ids.owner);
    expect(list).toHaveLength(5);
    expect(new Set(list.map((f) => f.targetId))).toEqual(new Set(foxers));
  });

  it("stores one row however many adds race (api#455)", async () => {
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        FavoriteSvc.addFavorite(ids.other, foxers[0], "foxer"),
      ),
    );

    expect(results.every((r) => r.added)).toBe(true);
    const rows = await prisma.favorite.count({
      where: { userId: ids.other, entityId: foxers[0], entityType: "foxer" },
    });
    expect(rows).toBe(1);
  });

  // api#759: the race only exists on the first add of an item, so each round
  // needs a fresh target. Before the fix most of these calls failed (P2002).
  it("never fails a racing add, round after round (api#759)", async () => {
    const targets = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        prisma.user.create({
          data: {
            email: `fav_race${i}_${runId}@test.com`,
            password: "pw",
            name: `Race ${i}`,
          },
          select: { id: true },
        }),
      ),
    );
    foxers.push(...targets.map((t) => t.id));
    for (const { id } of targets) {
      const results = await Promise.allSettled(
        Array.from({ length: 5 }, () =>
          FavoriteSvc.addFavorite(ids.other, id, "foxer"),
        ),
      );
      expect(results.filter((r) => r.status === "rejected")).toEqual([]);
      const rows = await prisma.favorite.findMany({
        where: { userId: ids.other, entityId: id, entityType: "foxer" },
      });
      expect(rows).toHaveLength(1);
      // Every racing add answers with that one row, the caller's own.
      for (const r of results) {
        if (r.status !== "fulfilled") continue;
        expect(r.value.favorite).toMatchObject({
          id: rows[0].id,
          targetId: id,
        });
      }
    }
  });

  it("keeps one favourite per user when two users race on the same target (api#759)", async () => {
    const target = (
      await prisma.user.create({
        data: {
          email: `fav_shared_${runId}@test.com`,
          password: "pw",
          name: "Shared",
        },
        select: { id: true },
      })
    ).id;
    foxers.push(target);
    await Promise.all(
      [ids.owner, ids.other, ids.owner, ids.other].map((userId) =>
        FavoriteSvc.addFavorite(userId, target, "foxer"),
      ),
    );
    const rows = await prisma.favorite.findMany({
      where: { entityId: target, entityType: "foxer" },
      select: { userId: true },
    });
    expect(rows.map((r) => r.userId).sort()).toEqual(
      [ids.owner, ids.other].sort(),
    );
  });

  it("still fails an add on any other database error (api#759)", async () => {
    const upsert = vi
      .spyOn(prisma.favorite, "upsert")
      .mockRejectedValueOnce(
        Object.assign(new Error("connection lost"), { code: "P1001" }),
      );
    try {
      await expect(
        FavoriteSvc.addFavorite(ids.owner, foxers[3], "foxer"),
      ).rejects.toMatchObject({ code: "P1001" });
    } finally {
      upsert.mockRestore();
    }
  });

  it("returns the saved card with the add (app#415)", async () => {
    const { favorite } = await FavoriteSvc.addFavorite(
      ids.other,
      foxers[1],
      "foxer",
    );
    expect(favorite).toMatchObject({
      targetId: foxers[1],
      type: "foxer",
      foxer: { id: foxers[1], name: "Foxer 1" },
    });
  });

  it("lets only the owner delete a favourite by id", async () => {
    const mine = await prisma.favorite.findFirstOrThrow({
      where: { userId: ids.owner, entityId: foxers[2] },
    });

    await expect(
      FavoriteSvc.removeFavorite(mine.id, ids.other),
    ).rejects.toMatchObject({ status: 404 });
    expect(await prisma.favorite.count({ where: { id: mine.id } })).toBe(1);

    await FavoriteSvc.removeFavorite(mine.id, ids.owner);
    expect(await prisma.favorite.count({ where: { id: mine.id } })).toBe(0);
  });
});
