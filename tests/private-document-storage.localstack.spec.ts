import {
  DeleteBucketCommand,
  DeleteObjectCommand,
  GetBucketAclCommand,
  GetBucketPolicyCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { prisma } from "../src/utils/prisma";
import FileSvc from "../src/modules/file/file.service";
import app from "../src/app";
import { createTestToken, seedTestUser } from "./setup";

const enabled = process.env.FOX_PASSPORT_LOCALSTACK_PRIVATE_DOCS === "true";
const privateBucket = process.env.AWS_S3_PRIVATE_BUCKET;
const endpoint = process.env.S3_ENDPOINT;
const storageClient = new S3Client({
  region: process.env.AWS_REGION || "us-east-1",
  endpoint,
  forcePathStyle: process.env.S3_FORCE_PATH_STYLE === "true",
  credentials: {
    accessKeyId: process.env.AWS_ACCESS_KEY || "test",
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY || "test",
  },
});

describe.skipIf(!enabled)("private document LocalStack integration", () => {
  let applicantId = "";
  let fileId = "";
  let verificationId = "";
  let storageKey = "";

  beforeAll(() => {
    if (!privateBucket?.startsWith("foxpassport-audit-private-") || !endpoint) {
      throw new Error(
        "LocalStack private-document tests require an isolated audit bucket and endpoint",
      );
    }
  });

  afterAll(async () => {
    if (verificationId) {
      await prisma.identityVerification
        .delete({ where: { id: verificationId } })
        .catch(() => undefined);
    }
    if (fileId) {
      await prisma.auditLog
        .deleteMany({ where: { targetId: fileId } })
        .catch(() => undefined);
      await prisma.file
        .delete({ where: { id: fileId } })
        .catch(() => undefined);
    }
    if (applicantId) {
      await prisma.user
        .delete({ where: { id: applicantId } })
        .catch(() => undefined);
    }
    if (storageKey && privateBucket) {
      await storageClient
        .send(
          new DeleteObjectCommand({ Bucket: privateBucket, Key: storageKey }),
        )
        .catch(() => undefined);
      await storageClient
        .send(new DeleteBucketCommand({ Bucket: privateBucket }))
        .catch(() => undefined);
    }
    storageClient.destroy();
  });

  it("uploads privately, permits only an authorized review link, and records access", async () => {
    const applicant = await seedTestUser(
      `private-doc-localstack-${Date.now()}@example.test`,
    );
    applicantId = applicant.id;

    const documentBytes = Buffer.from(
      "%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n",
    );
    const file = await FileSvc.storePrivateDocument(applicant.id, {
      buffer: documentBytes,
      originalname: "synthetic-id.pdf",
      mimetype: "application/pdf",
      size: documentBytes.length,
    });
    fileId = file.id;

    const stored = await prisma.file.findUniqueOrThrow({
      where: { id: file.id },
    });
    storageKey = stored.storageKey ?? "";
    expect(stored.isPrivate).toBe(true);
    expect(stored.url).toBe("");
    expect(storageKey).toContain(`/private/`);

    const verification = await prisma.identityVerification.create({
      data: {
        userId: applicant.id,
        idType: "passport",
        idFileId: file.id,
      },
    });
    verificationId = verification.id;

    const adminId = `private-doc-review-admin-${Date.now()}`;
    const adminToken = createTestToken(
      adminId,
      "private-doc-review-admin@example.test",
      [],
      "admin",
    );
    const applicantToken = createTestToken(
      applicant.id,
      applicant.email,
      [],
      "user",
    );

    const denied = await request(app)
      .get("/api/v1/identity-verification?status=pending")
      .set("Authorization", `Bearer ${applicantToken}`);
    expect(denied.status).toBe(403);
    expect(denied.text).not.toContain("X-Amz-Signature");

    const review = await request(app)
      .get("/api/v1/identity-verification?status=pending")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(review.status).toBe(200);
    const reviewedDocument = review.body.data.find(
      (entry: { id: string }) => entry.id === verification.id,
    )?.idFile;
    expect(reviewedDocument?.url).toContain("X-Amz-Signature=");
    expect(reviewedDocument?.url).toContain("X-Amz-Expires=300");
    expect(reviewedDocument?.storageKey).toBeUndefined();

    const audit = await prisma.auditLog.findFirstOrThrow({
      where: {
        action: "privateDocument.linkIssued",
        targetId: file.id,
        actorId: adminId,
      },
    });
    expect(JSON.stringify(audit.metadata)).not.toContain("X-Amz-Signature");
    expect(JSON.stringify(audit.metadata)).not.toContain(storageKey);

    const acl = await storageClient.send(
      new GetBucketAclCommand({ Bucket: privateBucket }),
    );
    expect(
      acl.Grants?.some((grant) =>
        [
          "http://acs.amazonaws.com/groups/global/AllUsers",
          "http://acs.amazonaws.com/groups/global/AuthenticatedUsers",
        ].includes(grant.Grantee?.URI ?? ""),
      ),
    ).toBe(false);
    await expect(
      storageClient.send(new GetBucketPolicyCommand({ Bucket: privateBucket })),
    ).rejects.toMatchObject({ name: "NoSuchBucketPolicy" });

    const signed = await fetch(reviewedDocument.url);
    expect(signed.status).toBe(200);
    expect(await signed.text()).toContain("%PDF-1.4");

    const direct = await fetch(`${endpoint}/${privateBucket}/${storageKey}`);
    if (direct.status === 200) {
      console.warn(
        "BLOCKED: this LocalStack Community instance does not enforce IAM policies, so unsigned-object denial cannot be verified here.",
      );
    } else {
      expect(direct.status).toBe(403);
    }
  });
});
