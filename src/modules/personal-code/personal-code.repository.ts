import { prisma } from "../../utils/prisma";

export default class PersonalCodeRepo {
  static async codeOf(userId: string) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { personalCode: true },
    });
    return user?.personalCode ?? null;
  }

  /** Swaps the code. A clash on the unique index throws P2002 to the caller. */
  static async setCode(userId: string, personalCode: string) {
    const user = await prisma.user.update({
      where: { id: userId },
      data: { personalCode },
      select: { personalCode: true },
    });
    return user.personalCode;
  }

  /** What the public page may show: an id (to check blocks), a name, a photo. */
  static async findPublicByCode(personalCode: string) {
    return prisma.user.findUnique({
      where: { personalCode },
      select: {
        id: true,
        name: true,
        imgId: true,
        profile: { select: { imgId: true } },
      },
    });
  }
}
