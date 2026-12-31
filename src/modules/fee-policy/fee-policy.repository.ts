import type { Prisma } from "@prisma/client";
import { prisma } from "../../utils/prisma";

export default class FeePolicyRepo {
  /** The last version activated, or null when none ever was. */
  static async current() {
    return prisma.feePolicyVersion.findFirst({
      where: { activatedAt: { not: null } },
      orderBy: [{ activatedAt: "desc" }, { version: "desc" }],
    });
  }

  static async findById(id: string) {
    return prisma.feePolicyVersion.findUnique({ where: { id } });
  }

  static async findDraft() {
    return prisma.feePolicyVersion.findFirst({ where: { activatedAt: null } });
  }

  static async findActivated() {
    return prisma.feePolicyVersion.findMany({
      where: { activatedAt: { not: null } },
      orderBy: [{ activatedAt: "desc" }, { version: "desc" }],
    });
  }

  static async create(data: Prisma.FeePolicyVersionUncheckedCreateInput) {
    return prisma.feePolicyVersion.create({ data });
  }

  /** False when the draft was activated or discarded meanwhile. */
  static async updateDraft(
    id: string,
    data: Prisma.FeePolicyVersionUncheckedUpdateManyInput,
  ) {
    const { count } = await prisma.feePolicyVersion.updateMany({
      where: { id, activatedAt: null },
      data,
    });
    return count === 1;
  }

  /**
   * As `updateDraft`, only if the draft is still the one that was reviewed:
   * `updatedAt` moves with every edit.
   */
  static async activateDraft(
    id: string,
    reviewedAt: Date,
    data: Prisma.FeePolicyVersionUncheckedUpdateManyInput,
  ) {
    const { count } = await prisma.feePolicyVersion.updateMany({
      where: { id, activatedAt: null, updatedAt: reviewedAt },
      data,
    });
    return count === 1;
  }

  static async deleteDraft(id: string) {
    const { count } = await prisma.feePolicyVersion.deleteMany({
      where: { id, activatedAt: null },
    });
    return count === 1;
  }
}
