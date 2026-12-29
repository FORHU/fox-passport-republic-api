import { prisma } from "../../src/utils/prisma";

/**
 * Deletes the agreements of these people, and the template versions these
 * admins wrote. Triggers refuse that on purpose, so it switches them off for
 * one transaction, which takes a superuser: test databases only.
 */
export async function deleteAgreements(userIds: string[], adminIds: string[]) {
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
    const agreement = { userId: { in: userIds } };
    await tx.agreementDisputeEvent.deleteMany({
      where: { dispute: { agreement } },
    });
    await tx.agreementDispute.deleteMany({ where: { agreement } });
    await tx.agreementEvent.deleteMany({ where: { agreement } });
    await tx.agreementSignature.deleteMany({ where: { agreement } });
    await tx.agreement.deleteMany({ where: agreement });
    await tx.agreementTemplateVersion.deleteMany({
      where: { createdById: { in: adminIds } },
    });
  });
}
