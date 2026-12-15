import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { prisma } from "../src/utils/prisma";
import { createTestToken } from "./setup";
import app from "../src/app";

// api#744: role-application and identity-verification decisions are audited.
describe("role and identity review audit events", () => {
  const run = Math.random().toString(36).slice(2, 9);
  let admin: { id: string; email: string };
  let applicant: { id: string; email: string };
  let second: { id: string; email: string };
  let fileId: string;
  const roleIds: string[] = [];
  const idvIds: string[] = [];
  const auth = (user: typeof admin, role: "admin" | "user") =>
    `Bearer ${createTestToken(user.id, user.email, [], role)}`;

  beforeAll(async () => {
    const makeUser = (name: string, systemRole: "admin" | "user") =>
      prisma.user.create({
        data: {
          email: `review_audit_${name}_${run}@test.com`,
          password: "pw",
          name,
          isEmailVerified: true,
          systemRole,
        },
        select: { id: true, email: true },
      });
    [admin, applicant, second] = await Promise.all([
      makeUser("admin", "admin"),
      makeUser("applicant", "user"),
      makeUser("second", "user"),
    ]);
    fileId = (
      await prisma.file.create({
        data: { url: "test/id.webp", name: "id.webp", type: "image/webp" },
        select: { id: true },
      })
    ).id;
    for (const user of [applicant, second]) {
      const rr = await prisma.roleRequest.create({
        data: { userId: user.id, roleType: "eventFoxer" },
        select: { id: true },
      });
      roleIds.push(rr.id);
      const iv = await prisma.identityVerification.create({
        data: { userId: user.id, idType: "passport", idFileId: fileId },
        select: { id: true },
      });
      idvIds.push(iv.id);
    }
  });

  afterAll(async () => {
    const ids = [...roleIds, ...idvIds];
    await prisma.auditLog.deleteMany({ where: { targetId: { in: ids } } });
    await prisma.roleRequest.deleteMany({ where: { id: { in: roleIds } } });
    await prisma.identityVerification.deleteMany({
      where: { id: { in: idvIds } },
    });
    await prisma.file.deleteMany({ where: { id: fileId } });
    await prisma.notification.deleteMany({
      where: { userId: { in: [admin.id, applicant.id, second.id] } },
    });
    await prisma.user.deleteMany({
      where: { id: { in: [admin.id, applicant.id, second.id] } },
    });
  });

  const audit = (targetId: string) =>
    prisma.auditLog.findMany({ where: { targetId } });

  it("refuses a non-admin and records no decision", async () => {
    const res = await request(app)
      .patch(`/api/v1/role-requests/review/${roleIds[0]}`)
      .set("Authorization", auth(applicant, "user"))
      .send({ status: "approved" });
    expect(res.status).toBe(403);
    const idv = await request(app)
      .patch(`/api/v1/identity-verification/${idvIds[0]}/review`)
      .set("Authorization", auth(applicant, "user"))
      .send({ decision: "approved" });
    expect(idv.status).toBe(403);
    expect(await audit(roleIds[0])).toHaveLength(0);
    expect(await audit(idvIds[0])).toHaveLength(0);
  });

  it("records role application approval, and rejection with its reason (D6)", async () => {
    const ok = await request(app)
      .patch(`/api/v1/role-requests/review/${roleIds[0]}`)
      .set("Authorization", auth(admin, "admin"))
      .send({ status: "approved" });
    expect(ok.status).toBe(200);
    const no = await request(app)
      .patch(`/api/v1/role-requests/review/${roleIds[1]}`)
      .set("Authorization", auth(admin, "admin"))
      .send({ status: "rejected", rejectionReason: "secret-reason-text" });
    expect(no.status).toBe(200);

    const [approved] = await audit(roleIds[0]);
    expect(approved).toMatchObject({
      actorId: admin.id,
      actorEmail: admin.email,
      action: "moderation.roleRequest.approved",
      outcome: "allowed",
      metadata: expect.objectContaining({
        roleType: "eventFoxer",
        applicantId: applicant.id,
        previousStatus: "pending",
        newStatus: "approved",
      }),
    });
    const [rejected] = await audit(roleIds[1]);
    expect(rejected.action).toBe("moderation.roleRequest.rejected");
    expect(rejected.metadata).toMatchObject({ reason: "secret-reason-text" });
  });

  it("records identity verification approval, and rejection with its reason (D6)", async () => {
    const ok = await request(app)
      .patch(`/api/v1/identity-verification/${idvIds[0]}/review`)
      .set("Authorization", auth(admin, "admin"))
      .send({ decision: "approved" });
    expect(ok.status).toBe(200);
    const no = await request(app)
      .patch(`/api/v1/identity-verification/${idvIds[1]}/review`)
      .set("Authorization", auth(admin, "admin"))
      .send({ decision: "rejected", reason: "secret-reason-text" });
    expect(no.status).toBe(200);

    const [approved] = await audit(idvIds[0]);
    expect(approved).toMatchObject({
      actorId: admin.id,
      action: "moderation.identityVerification.approved",
      metadata: expect.objectContaining({
        applicantId: applicant.id,
        previousStatus: "pending",
        newStatus: "approved",
      }),
    });
    const [rejected] = await audit(idvIds[1]);
    expect(rejected.action).toBe("moderation.identityVerification.rejected");
    expect(rejected.metadata).toMatchObject({ reason: "secret-reason-text" });
  });
});
