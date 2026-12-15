import { PrismaClient } from "@prisma/client";

/**
 * One approved Event Coordinator for local testing (api#608).
 *
 * Being an Event Coordinator takes more than the specialty: an approved
 * application with a background clearance the applicant uploaded
 * (utils/partner-role-rules isEventCoordinator). So this builds what an
 * admin's approval of a real Provider application leaves behind, not a bare
 * specialty row:
 *   - a private clearance File uploaded by the applicant,
 *   - an approved providerFoxer RoleRequest, reviewed by the seeded admin,
 *     whose application names event_coordinators and points at that file,
 *   - the declared specialty, as approval copies it (role-request.service).
 *
 * Local seed only, like every account here (prisma/seed.ts refuses shared
 * databases). Running it again leaves one of each.
 */
export const SEED_COORDINATOR_EMAIL = "coordinator@example.com";

/**
 * Where the seeded clearance is stored: under the person's private documents
 * (users/<id>/private/), the only place the bucket policy keeps private
 * (api#737, D10), like any applicant's upload.
 */
export const clearanceKeyFor = (userId: string) =>
  `users/${userId}/private/seed-background-clearance.pdf`;

export async function seedApprovedCoordinator(
  prisma: PrismaClient,
  users: { id: string; email: string }[],
) {
  console.log("Starting approved Event Coordinator seed...");

  const coordinator = users.find((u) => u.email === SEED_COORDINATOR_EMAIL);
  const admin = users.find((u) => u.email === "admin@example.com");
  if (!coordinator || !admin) {
    console.log("  ⚠ coordinator or admin not seeded; skipping");
    return;
  }

  await makeApprovedCoordinator(prisma, coordinator.id, admin.id);
  console.log(`  ✓ ${SEED_COORDINATOR_EMAIL} — approved Event Coordinator`);
}

/**
 * Makes [userId] an approved Event Coordinator the way an admin's approval
 * does: clearance file, approved Provider application naming the specialty,
 * the specialty itself. The caller grants `providerFoxer`. [adminId] is the
 * reviewer, or null when no admin is seeded. Safe to run again.
 */
export async function makeApprovedCoordinator(
  prisma: PrismaClient,
  userId: string,
  adminId: string | null,
) {
  const coordinator = { id: userId };
  const admin = { id: adminId };
  const storageKey = clearanceKeyFor(userId);
  const existingFile = await prisma.file.findFirst({
    where: { uploadedBy: coordinator.id, storageKey },
    select: { id: true },
  });
  const clearance = existingFile
    ? await prisma.file.update({
        where: { id: existingFile.id },
        data: { deletedAt: null },
        select: { id: true },
      })
    : await prisma.file.create({
        data: {
          // Private documents keep `url` empty and are read by storage key.
          url: "",
          isPrivate: true,
          storageKey,
          name: "background-clearance.pdf",
          type: "application/pdf",
          uploadedBy: coordinator.id,
        },
        select: { id: true },
      });

  const application = {
    specializations: ["event_coordinators"],
    mainSpecialty: "event_coordinators",
    experience: 5,
    backgroundClearanceFileId: clearance.id,
  };

  const existingRequest = await prisma.roleRequest.findFirst({
    where: { userId: coordinator.id, roleType: "providerFoxer" },
    select: { id: true },
  });
  const review = {
    status: "approved" as const,
    reviewedBy: admin.id,
    reviewedAt: new Date(),
  };
  if (existingRequest) {
    await prisma.roleRequest.update({
      where: { id: existingRequest.id },
      data: {
        ...review,
        providerFoxerApplication: {
          upsert: { create: application, update: application },
        },
      },
    });
  } else {
    await prisma.roleRequest.create({
      data: {
        userId: coordinator.id,
        roleType: "providerFoxer",
        ...review,
        providerFoxerApplication: { create: application },
      },
    });
  }

  await prisma.foxerSpecialization.upsert({
    where: {
      userId_roleType_category: {
        userId: coordinator.id,
        roleType: "providerFoxer",
        category: "event_coordinators",
      },
    },
    update: { source: "declared" },
    create: {
      userId: coordinator.id,
      roleType: "providerFoxer",
      category: "event_coordinators",
      source: "declared",
    },
  });
}
