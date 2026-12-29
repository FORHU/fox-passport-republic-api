import { createHash, randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import app from "../src/app";
import { prisma } from "../src/utils/prisma";
import { signTestSession } from "./helpers/test-session";

const ROOT = "/api/v1/consent";
const runId = randomUUID().slice(0, 8);

async function makePerson(systemRole: "user" | "admin") {
  const email = `consent-${systemRole}-${runId}-${randomUUID().slice(0, 4)}@test.com`;
  const user = await prisma.user.create({
    data: { email, name: "Consent Test", systemRole },
    select: { id: true, email: true },
  });
  return {
    ...user,
    token: signTestSession({ userId: user.id, email, systemRole }),
  };
}

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
const digest = (text: string) =>
  createHash("sha256")
    .update(text.replace(/\r\n?/g, "\n"), "utf8")
    .digest("hex");

describe("consent evidence contract (api#982)", () => {
  let citizen: Awaited<ReturnType<typeof makePerson>>;
  let otherCitizen: Awaited<ReturnType<typeof makePerson>>;
  let admin: Awaited<ReturnType<typeof makePerson>>;
  let version: string;
  let sha256: string;
  let recordId: string;
  let assetBookingId: string;
  let assetId: string;

  beforeAll(async () => {
    citizen = await makePerson("user");
    otherCitizen = await makePerson("user");
    admin = await makePerson("admin");
    const policy = await prisma.cancellationPolicy.create({
      data: {
        name: `Consent test policy ${runId}`,
        rules: { create: [{ hoursBeforeEvent: 24, refundPercent: 50 }] },
      },
      select: { id: true },
    });
    const asset = await prisma.asset.create({
      data: {
        ownerId: admin.id,
        category: "equipment",
        name: `Consent test gear ${runId}`,
        description: "Synthetic consent integration fixture.",
        price: 1000,
        billingRate: "daily",
        status: "available",
        cancellationPolicyId: policy.id,
      },
      select: { id: true },
    });
    assetId = asset.id;
    assetBookingId = (
      await prisma.assetBooking.create({
        data: {
          assetId: asset.id,
          userId: citizen.id,
          startDate: new Date(Date.now() + 86_400_000),
          endDate: new Date(Date.now() + 2 * 86_400_000),
          totalAmount: 1000,
        },
        select: { id: true },
      })
    ).id;
    version = `draft-${runId}`;
    const response = await request(app)
      .post(`${ROOT}/admin/documents/drafts`)
      .set(auth(admin.token))
      .send({
        type: "terms",
        version,
        canonicalMarkdown: "# Test draft\r\n\nOnly synthetic test text.",
        publicUrl: "/terms",
        contexts: ["registration", "checkout"],
      });
    expect(response.status).toBe(201);
    sha256 = digest("# Test draft\n\nOnly synthetic test text.");
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("publishes a draft manifest and canonical Markdown hash without enabling enforcement", async () => {
    const manifest = await request(app).get(
      `${ROOT}/documents/current?context=registration`,
    );
    expect(manifest.status).toBe(200);
    expect(manifest.body.data.enforcementEnabled).toBe(false);
    expect(manifest.body.data.documents).toContainEqual(
      expect.objectContaining({
        type: "terms",
        version,
        sha256,
        status: "draft",
        canonicalMarkdown: "# Test draft\n\nOnly synthetic test text.",
      }),
    );
  });

  it("keeps the approved document current when a newer draft is added", async () => {
    const approvedText = "# Approved privacy version";
    const approved = await prisma.consentDocumentVersion.create({
      data: {
        type: "privacy",
        version: `approved-${runId}`,
        status: "approved",
        canonicalMarkdown: approvedText,
        sha256: digest(approvedText),
        publicUrl: "/privacy",
        contexts: ["registration"],
        createdById: admin.id,
      },
      select: { version: true },
    });
    const draft = await request(app)
      .post(`${ROOT}/admin/documents/drafts`)
      .set(auth(admin.token))
      .send({
        type: "privacy",
        version: `draft-after-approved-${runId}`,
        canonicalMarkdown: "# New privacy draft",
        publicUrl: "/privacy",
        contexts: ["registration"],
      });
    expect(draft.status).toBe(201);

    const manifest = await request(app).get(
      `${ROOT}/documents/current?context=registration`,
    );
    expect(manifest.body.data.documents).toContainEqual(
      expect.objectContaining({
        type: "privacy",
        version: approved.version,
        status: "approved",
      }),
    );
  });

  it("rejects acceptance of an older draft after a newer version is current", async () => {
    const oldText = "# Older privacy draft";
    const oldVersion = `privacy-old-${runId}`;
    const oldDraft = await request(app)
      .post(`${ROOT}/admin/documents/drafts`)
      .set(auth(admin.token))
      .send({
        type: "privacy",
        version: oldVersion,
        canonicalMarkdown: oldText,
        publicUrl: "/privacy",
        contexts: ["foxer_onboarding"],
      });
    expect(oldDraft.status).toBe(201);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const newDraft = await request(app)
      .post(`${ROOT}/admin/documents/drafts`)
      .set(auth(admin.token))
      .send({
        type: "privacy",
        version: `privacy-new-${runId}`,
        canonicalMarkdown: "# Newer privacy draft",
        publicUrl: "/privacy",
        contexts: ["foxer_onboarding"],
      });
    expect(newDraft.status).toBe(201);
    const current = await request(app).get(
      `${ROOT}/documents/current?context=foxer_onboarding`,
    );
    expect(current.body.data.documents).toContainEqual(
      expect.objectContaining({
        type: "privacy",
        version: `privacy-new-${runId}`,
      }),
    );

    const stale = await request(app)
      .post(`${ROOT}/acceptances`)
      .set(auth(citizen.token))
      .send({
        context: "foxer_onboarding",
        acceptances: [
          {
            type: "privacy",
            version: oldVersion,
            sha256: digest(oldText),
            accepted: true,
            idempotencyKey: `consent-${runId}-old-version`,
          },
        ],
      });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe("CONSENT_OUTDATED");
  });

  it("records session-derived acceptance once and returns the same record on retry", async () => {
    const body = {
      context: "registration",
      acceptances: [
        {
          type: "terms",
          version,
          sha256,
          accepted: true,
          idempotencyKey: `consent-${runId}-terms`,
        },
      ],
    };
    const first = await request(app)
      .post(`${ROOT}/acceptances`)
      .set(auth(citizen.token))
      .send(body);
    const retry = await request(app)
      .post(`${ROOT}/acceptances`)
      .set(auth(citizen.token))
      .send(body);

    expect(first.status).toBe(201);
    expect(retry.status).toBe(201);
    expect(first.body.data.records[0].id).toBe(retry.body.data.records[0].id);
    expect(first.body.data.records[0].userId).toBe(citizen.id);
    expect(first.body.data.records[0].userId).not.toBe(otherCitizen.id);
    expect(first.body.data.records[0].documentStatusSnapshot).toBe("draft");
    expect(first.body.data.draftDocumentRecorded).toBe(true);
    expect(first.body.data.hashesVerified).toBe(true);
    expect(first.body.data.records[0].acceptedAt).toBeTruthy();
    recordId = first.body.data.records[0].id;
  });

  it("refuses stale hashes and idempotency-key reuse for different evidence", async () => {
    const spoof = await request(app)
      .post(`${ROOT}/acceptances`)
      .set(auth(citizen.token))
      .send({
        context: "registration",
        userId: otherCitizen.id,
        acceptances: [],
      });
    expect(spoof.status).toBe(400);

    const stale = await request(app)
      .post(`${ROOT}/acceptances`)
      .set(auth(citizen.token))
      .send({
        context: "registration",
        acceptances: [
          {
            type: "terms",
            version,
            sha256: "0".repeat(64),
            accepted: true,
            idempotencyKey: `consent-${runId}-stale`,
          },
        ],
      });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe("CONSENT_OUTDATED");

    const reused = await request(app)
      .post(`${ROOT}/acceptances`)
      .set(auth(citizen.token))
      .send({
        context: "checkout",
        acceptances: [
          {
            type: "terms",
            version,
            sha256,
            accepted: true,
            idempotencyKey: `consent-${runId}-terms`,
          },
        ],
      });
    expect(reused.status).toBe(409);
    expect(reused.body.code).toBe("IDEMPOTENCY_KEY_REUSED");
  });

  it("lets a citizen read only their own evidence and audits admin reads", async () => {
    const mine = await request(app)
      .get(`${ROOT}/acceptances/mine`)
      .set(auth(citizen.token));
    expect(mine.status).toBe(200);
    expect(
      mine.body.data.records.some((row: { id: string }) => row.id === recordId),
    ).toBe(true);

    const adminRead = await request(app)
      .get(`${ROOT}/admin/acceptances/users/${citizen.id}`)
      .set(auth(admin.token));
    expect(adminRead.status).toBe(200);
    const audit = await prisma.auditLog.findFirst({
      where: {
        action: "consent.records.read",
        actorId: admin.id,
        targetId: citizen.id,
        outcome: "allowed",
      },
    });
    expect(audit).not.toBeNull();

    const stranger = await request(app)
      .get(`${ROOT}/admin/acceptances/users/${citizen.id}`)
      .set(auth(otherCitizen.token));
    expect(stranger.status).toBe(403);
  });

  it("stores optional marketing choices separately and appends withdrawal", async () => {
    const optIn = await request(app)
      .post(`${ROOT}/optional-preferences`)
      .set(auth(citizen.token))
      .send({
        purpose: "marketing",
        action: "opted_in",
        context: "registration",
        idempotencyKey: `consent-${runId}-optin`,
      });
    const withdrawal = await request(app)
      .post(`${ROOT}/optional-preferences`)
      .set(auth(citizen.token))
      .send({
        purpose: "marketing",
        action: "withdrawn",
        context: "registration",
        idempotencyKey: `consent-${runId}-withdraw`,
      });
    expect(optIn.status).toBe(201);
    expect(withdrawal.status).toBe(201);
    expect(withdrawal.body.data.id).not.toBe(optIn.body.data.id);

    const mine = await request(app)
      .get(`${ROOT}/acceptances/mine`)
      .set(auth(citizen.token));
    expect(mine.body.data.optionalPreferences).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ action: "opted_in" }),
        expect.objectContaining({ action: "withdrawn" }),
      ]),
    );
  });

  it("binds checkout acceptance to the server's exact cancellation snapshot", async () => {
    const beforeRead = await prisma.assetBooking.findUniqueOrThrow({
      where: { id: assetBookingId },
      select: { cancellationPolicySnapshot: true },
    });
    expect(beforeRead.cancellationPolicySnapshot).toBeNull();
    const response = await request(app)
      .get(`${ROOT}/cancellation-policy/asset/${assetBookingId}`)
      .set(auth(citizen.token));
    expect(response.status).toBe(200);
    const afterRead = await prisma.assetBooking.findUniqueOrThrow({
      where: { id: assetBookingId },
      select: { cancellationPolicySnapshot: true },
    });
    expect(afterRead.cancellationPolicySnapshot).toBeNull();
    expect(response.body.data.snapshot).toEqual({
      name: expect.stringContaining("Consent test policy"),
      rules: [{ hoursBeforeEvent: 24, refundPercent: 50 }],
    });

    const stale = await request(app)
      .post(`${ROOT}/acceptances`)
      .set(auth(citizen.token))
      .send({
        context: "checkout",
        acceptances: [
          {
            type: "cancellation_policy",
            version: response.body.data.version,
            sha256: "0".repeat(64),
            accepted: true,
            idempotencyKey: `consent-${runId}-policy-stale`,
            booking: { kind: "asset", id: assetBookingId },
          },
        ],
      });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe("CONSENT_OUTDATED");

    const accepted = await request(app)
      .post(`${ROOT}/acceptances`)
      .set(auth(citizen.token))
      .send({
        context: "checkout",
        acceptances: [
          {
            type: "cancellation_policy",
            version: response.body.data.version,
            sha256: response.body.data.sha256,
            accepted: true,
            idempotencyKey: `consent-${runId}-policy`,
            booking: { kind: "asset", id: assetBookingId },
          },
        ],
      });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(201);
    expect(accepted.body.data.records[0]).toMatchObject({
      documentType: "cancellation_policy",
      documentVersion: response.body.data.version,
      subjectType: "asset",
      subjectId: assetBookingId,
      subjectSha256: response.body.data.sha256,
    });
    const afterAcceptance = await prisma.assetBooking.findUniqueOrThrow({
      where: { id: assetBookingId },
      select: { cancellationPolicySnapshot: true },
    });
    expect(afterAcceptance.cancellationPolicySnapshot).toEqual(
      response.body.data.snapshot,
    );

    const stranger = await request(app)
      .get(`${ROOT}/cancellation-policy/asset/${assetBookingId}`)
      .set(auth(otherCitizen.token));
    expect(stranger.status).toBe(404);
  });

  it("does not stamp a booking that is no longer waiting for payment", async () => {
    const confirmedBooking = await prisma.assetBooking.create({
      data: {
        assetId,
        userId: citizen.id,
        startDate: new Date(Date.now() + 3 * 86_400_000),
        endDate: new Date(Date.now() + 4 * 86_400_000),
        totalAmount: 1000,
        status: "confirmed",
        paymentStatus: "paid",
      },
      select: { id: true },
    });
    const policy = await request(app)
      .get(`${ROOT}/cancellation-policy/asset/${confirmedBooking.id}`)
      .set(auth(citizen.token));
    expect(policy.status).toBe(200);
    const accepted = await request(app)
      .post(`${ROOT}/acceptances`)
      .set(auth(citizen.token))
      .send({
        context: "checkout",
        acceptances: [
          {
            type: "cancellation_policy",
            version: policy.body.data.version,
            sha256: policy.body.data.sha256,
            accepted: true,
            idempotencyKey: `consent-${runId}-confirmed-policy`,
            booking: { kind: "asset", id: confirmedBooking.id },
          },
        ],
      });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(201);
    const unchanged = await prisma.assetBooking.findUniqueOrThrow({
      where: { id: confirmedBooking.id },
      select: { cancellationPolicySnapshot: true },
    });
    expect(unchanged.cancellationPolicySnapshot).toBeNull();
  });

  it("rejects document and evidence updates or deletes at the database boundary", async () => {
    const document = await prisma.consentDocumentVersion.findUniqueOrThrow({
      where: { type_version: { type: "terms", version } },
    });
    await expect(
      prisma.consentDocumentVersion.update({
        where: { id: document.id },
        data: { canonicalMarkdown: "rewritten" },
      }),
    ).rejects.toThrow();
    await expect(
      prisma.consentRecord.update({
        where: { id: recordId },
        data: { documentSha256: "f".repeat(64) },
      }),
    ).rejects.toThrow();
    await expect(
      prisma.consentRecord.delete({ where: { id: recordId } }),
    ).rejects.toThrow();
    const preference = await prisma.optionalConsentEvent.findFirstOrThrow({
      where: { userId: citizen.id, purpose: "marketing", action: "opted_in" },
    });
    await expect(
      prisma.optionalConsentEvent.update({
        where: { id: preference.id },
        data: { action: "withdrawn" },
      }),
    ).rejects.toThrow();
  });
});
