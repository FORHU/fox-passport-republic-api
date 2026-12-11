import { afterEach, describe, expect, it, vi } from "vitest";
import PlaceRepo from "../src/modules/place/place.repository";
import PlaceSvc from "../src/modules/place/place.service";
import { prisma } from "../src/utils/prisma";

/**
 * Deleting a Place when a link is written between the use count and the
 * delete (api#641): the database refuses with P2003 and the Place is
 * archived instead, so no link is ever broken.
 */
describe("place delete race", () => {
  afterEach(() => vi.restoreAllMocks());

  const place = {
    id: "place-1",
    creatorId: "creator",
    name: "Garcia home",
    addressLine: "12 Mabini Street",
    city: "City of Tagaytay",
    state: "Cavite",
    country: "Philippines",
    lat: 14.1,
    lng: 120.9,
    notes: null,
    archivedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  it("deleteIfUnused returns false when the database refuses with P2003", async () => {
    vi.spyOn(prisma.place, "delete").mockRejectedValue({ code: "P2003" });
    await expect(PlaceRepo.deleteIfUnused("place-1")).resolves.toBe(false);
  });

  it("deleteIfUnused passes any other error on", async () => {
    vi.spyOn(prisma.place, "delete").mockRejectedValue({ code: "P1001" });
    await expect(PlaceRepo.deleteIfUnused("place-1")).rejects.toEqual({
      code: "P1001",
    });
  });

  it("archives when the count was 0 but the delete is refused", async () => {
    vi.spyOn(PlaceRepo, "findById").mockResolvedValue(place);
    vi.spyOn(PlaceRepo, "countUses").mockResolvedValue(0);
    vi.spyOn(PlaceRepo, "deleteIfUnused").mockResolvedValue(false);
    const update = vi
      .spyOn(PlaceRepo, "update")
      .mockResolvedValue({ ...place, archivedAt: new Date() });
    const res = await PlaceSvc.archive("creator", "place-1");
    expect(update).toHaveBeenCalledWith("place-1", {
      archivedAt: expect.any(Date),
    });
    expect(res).toMatchObject({
      id: "place-1",
      archived: true,
      removed: false,
    });
  });

  it("never deletes another creator's Place", async () => {
    vi.spyOn(PlaceRepo, "findById").mockResolvedValue(place);
    const remove = vi.spyOn(PlaceRepo, "deleteIfUnused");
    await expect(
      PlaceSvc.archive("someone-else", "place-1"),
    ).rejects.toMatchObject({ status: 404 });
    expect(remove).not.toHaveBeenCalled();
  });
});
