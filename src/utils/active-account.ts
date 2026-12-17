import { prisma } from "./prisma";
import { notFound } from "./errors";

/**
 * 404 for an account that doesn't exist or was deleted (D3, api#794): its
 * public pages answer as if it never existed, so nothing about it (scores,
 * achievements) is shown after deletion.
 */
export async function assertActiveAccount(userId: string): Promise<void> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { deletedAt: true },
  });
  if (!user || user.deletedAt) throw notFound("User");
}
