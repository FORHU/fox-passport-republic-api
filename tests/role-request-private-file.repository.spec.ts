import { beforeEach, describe, expect, it, vi } from "vitest";

const findMany = vi.hoisted(() => vi.fn());
vi.mock("../src/utils/prisma", () => ({
  prisma: { roleRequest: { findMany } },
}));

const { default: RoleRequestRepo } = await import(
  "../src/modules/role-request/role-request.repository"
);

describe("getMyRequests private-file projection", () => {
  beforeEach(() => vi.clearAllMocks());

  it("selects safe proof-of-funds metadata without a storage key", async () => {
    findMany.mockResolvedValue([]);

    await RoleRequestRepo.getMyRequests("applicant-1");

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: "applicant-1" },
        include: expect.objectContaining({
          investorApplication: {
            include: {
              proofOfFunds: {
                select: { id: true, type: true, createdAt: true },
              },
            },
          },
        }),
      }),
    );
  });
});
