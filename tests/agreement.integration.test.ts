import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import app from "../src/app";
import AccountDeletionSvc from "../src/modules/account-deletion/account-deletion.service";
import AgreementSvc from "../src/modules/agreement/agreement.service";
import { EVENT_FOXER_DRAFT } from "../src/modules/agreement/event-foxer.draft";
import { prisma } from "../src/utils/prisma";
import { deleteAgreements } from "./helpers/agreement-cleanup";
import { signTestSession } from "./helpers/test-session";

/**
 * Foxer agreements over HTTP and through raw SQL, on real Postgres (api#942):
 * what is published or signed can't change, one signature wins when two arrive
 * at once, and the records outlive the account.
 */

const ADMIN = "/api/v1/admin/agreements";
const MINE = "/api/v1/agreements";
const DAY = 86_400_000;
const runId = randomUUID().slice(0, 8);
const inDays = (n: number) => new Date(Date.now() + n * DAY).toISOString();

interface Person {
  id: string;
  email: string;
  token: string;
}
const people: string[] = [];
let admin: Person;
let signer: Person;
let secretary: Person;

async function person(systemRole: "user" | "admin" | "admin_secretary") {
  const email = `agreement_${people.length}_${runId}@test.com`;
  const { id } = await prisma.user.create({
    data: {
      email,
      password: "pw",
      name: `Person ${people.length}`,
      systemRole,
    },
  });
  people.push(id);
  return {
    id,
    email,
    token: signTestSession({ userId: id, email, systemRole }),
  };
}

const call = (
  who: Person,
  method: "get" | "post" | "patch",
  path: string,
  body?: object,
) =>
  request(app)
    [method](path)
    .set("Authorization", `Bearer ${who.token}`)
    .send(body);

const TERMS = {
  platformCommissionPercent: "10",
  payoutDays: 3,
  terminationNoticeDays: 30,
};
const CONTENT = {
  title: "Event Foxer Agreement (test)",
  clauses: EVENT_FOXER_DRAFT.clauses.map((c) => ({
    ...c,
    body: `Test text for ${c.key}.`,
  })),
  termsDefinition: EVENT_FOXER_DRAFT.termsDefinition,
};

async function publishVersion(role = "eventFoxer") {
  const made = await call(admin, "post", `${ADMIN}/template-versions`, {
    role,
    ...CONTENT,
  });
  expect(made.status).toBe(201);
  const id = made.body.data.id as string;
  const res = await call(
    admin,
    "post",
    `${ADMIN}/template-versions/${id}/publish`,
  );
  expect(res.status).toBe(200);
  return id;
}

const prepare = (userId: string, over: object = {}) =>
  call(admin, "post", ADMIN, {
    userId,
    role: "eventFoxer",
    terms: TERMS,
    effectiveAt: inDays(-1),
    ...over,
  });

/** Prepared and sent; answers its id and the hash the Foxer is shown. */
async function sent(userId: string, over: object = {}) {
  const made = await prepare(userId, over);
  expect(made.status).toBe(201);
  const id = made.body.data.id as string;
  const res = await call(admin, "post", `${ADMIN}/${id}/send`);
  expect(res.status).toBe(200);
  return { id, hash: res.body.data.contentHash as string };
}
const accept = (foxer: Person, id: string, contentHash: string) =>
  call(foxer, "post", `${MINE}/${id}/accept`, { contentHash });
const countersign = (who: Person, id: string) =>
  call(who, "post", `${ADMIN}/${id}/countersign`);

async function accepted(foxer: Person, over: object = {}) {
  const { id, hash } = await sent(foxer.id, over);
  expect((await accept(foxer, id, hash)).status).toBe(200);
  return id;
}
async function activeFor(foxer: Person, over: object = {}) {
  const id = await accepted(foxer, over);
  expect((await countersign(signer, id)).status).toBe(200);
  return id;
}
const statusOf = async (id: string) =>
  (await prisma.agreement.findUniqueOrThrow({ where: { id } })).status;

let versionId = "";

beforeAll(async () => {
  admin = await person("admin");
  signer = await person("admin");
  secretary = await person("admin_secretary");
  versionId = await publishVersion();
});

afterAll(async () => {
  await deleteAgreements(people, people);
  await prisma.auditLog.deleteMany({ where: { actorId: { in: people } } });
  await prisma.user.deleteMany({ where: { id: { in: people } } });
});

describe("template versions", () => {
  it("makes the standard text as a draft, and won't publish it unfinished", async () => {
    const made = await call(admin, "post", `${ADMIN}/template-versions`, {
      role: "eventFoxer",
    });
    expect(made.status).toBe(201);
    expect(made.body.data.status).toBe("draft");
    expect(made.body.data.title).toContain("DRAFT - not legal advice");
    const res = await call(
      admin,
      "post",
      `${ADMIN}/template-versions/${made.body.data.id}/publish`,
    );
    expect(res.status).toBe(422);
    expect(res.body.code).toBe("TEXT_UNFINISHED");
  });

  it("has no standard text for the other roles, and none for a Coordinator", async () => {
    const path = `${ADMIN}/template-versions`;
    const res = await call(admin, "post", path, { role: "investor" });
    expect(res.body.code).toBe("NO_STANDARD_DRAFT");
    const organizer = await call(admin, "post", path, { role: "organizer" });
    expect(organizer.status).toBe(400);
  });

  it("won't publish with a required clause missing", async () => {
    const made = await call(admin, "post", `${ADMIN}/template-versions`, {
      role: "eventFoxer",
      ...CONTENT,
    });
    const path = `${ADMIN}/template-versions/${made.body.data.id}`;
    const patched = await call(admin, "patch", path, {
      clauses: CONTENT.clauses.filter((c) => c.key !== "refund_liability"),
    });
    expect(patched.status).toBe(200);
    const res = await call(admin, "post", `${path}/publish`);
    expect(res.status).toBe(422);
    expect(res.body.details.missing).toEqual(["refund_liability"]);
  });

  it("retires the version it replaces, and one of two at once is published last", async () => {
    const [a, b] = await Promise.all([
      publishVersion("venueFoxer"),
      publishVersion("venueFoxer"),
    ]);
    const rows = await prisma.agreementTemplateVersion.findMany({
      where: { id: { in: [a, b] } },
    });
    expect(rows.map((r) => r.status).sort()).toEqual(["published", "retired"]);
    expect(rows[0].version).not.toBe(rows[1].version);
  });

  it("can't be changed or deleted once published, not even in SQL", async () => {
    const res = await call(
      admin,
      "patch",
      `${ADMIN}/template-versions/${versionId}`,
      { title: "Changed" },
    );
    expect(res.status).toBe(409);
    await expect(
      prisma.$executeRaw`UPDATE agreement_template_versions SET title = 'x' WHERE id = ${versionId}`,
    ).rejects.toThrow(/cannot be changed/);
    await expect(
      prisma.$executeRaw`UPDATE agreement_template_versions SET status = 'retired', clauses = '[]' WHERE id = ${versionId}`,
    ).rejects.toThrow(/cannot be changed/);
    await expect(
      prisma.$executeRaw`UPDATE agreement_template_versions SET status = 'draft' WHERE id = ${versionId}`,
    ).rejects.toThrow(/cannot be changed/);
    await expect(
      prisma.$executeRaw`DELETE FROM agreement_template_versions WHERE id = ${versionId}`,
    ).rejects.toThrow(/cannot be deleted/);
  });
});

describe("from draft to active", () => {
  it("records both signatures, the history and the admin actions", async () => {
    const foxer = await person("user");
    const made = await prepare(foxer.id, { expiresAt: inDays(365) });
    const id = made.body.data.id as string;
    // Not theirs to see until it is sent.
    expect((await call(foxer, "get", `${MINE}/${id}`)).status).toBe(404);
    expect((await call(foxer, "get", MINE)).body.data.items).toEqual([]);
    await call(admin, "post", `${ADMIN}/${id}/send`);

    const shown = (await call(foxer, "get", `${MINE}/${id}`)).body.data;
    expect(shown.document.terms.platformCommissionPercent).toBe("10.00");
    expect(shown.document.clauses).toEqual(CONTENT.clauses);
    const done = await accept(foxer, id, shown.contentHash);
    expect(done.body.data.status).toBe("awaiting_countersignature");

    const signed = await countersign(signer, id);
    expect(signed.status).toBe(200);
    expect(signed.body.data.status).toBe("active");
    expect(signed.body.data.document.templateVersionId).toBe(versionId);
    expect(signed.body.data.signatures).toMatchObject([
      {
        signerId: foxer.id,
        capacity: "foxer",
        contentHash: shown.contentHash,
      },
      {
        signerId: signer.id,
        capacity: "company_representative",
        contentHash: shown.contentHash,
      },
    ]);
    expect(signed.body.data.signatures[0].signedAt).toBeTruthy();
    expect(
      signed.body.data.events.map((e: { toStatus: string }) => e.toStatus),
    ).toEqual([
      "draft",
      "awaiting_acceptance",
      "awaiting_countersignature",
      "active",
    ]);
    const audit = await prisma.auditLog.findMany({
      where: { targetId: id },
      orderBy: { createdAt: "asc" },
    });
    expect(audit.map((a) => [a.action, a.actorId])).toEqual([
      ["agreement.prepare", admin.id],
      ["agreement.send", admin.id],
      ["agreement.countersign", signer.id],
    ]);
  });

  it("refuses terms the version doesn't allow", async () => {
    const foxer = await person("user");
    for (const terms of [
      { ...TERMS, platformCommissionPercent: "100.01" },
      { ...TERMS, platformCommissionPercent: 10.5 },
      { ...TERMS, extra: "x" },
      { payoutDays: 3 },
    ]) {
      const res = await prepare(foxer.id, { terms });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("INVALID_TERMS");
    }
    const dates = { effectiveAt: inDays(10), expiresAt: inDays(5) };
    expect((await prepare(foxer.id, dates)).status).toBe(400);
    expect(await prisma.agreement.count({ where: { userId: foxer.id } })).toBe(
      0,
    );
  });

  it("refuses a hash that isn't what they were shown", async () => {
    const foxer = await person("user");
    const first = await sent(foxer.id);
    await call(admin, "post", `${ADMIN}/${first.id}/withdraw`, {
      reason: "Wrong rate",
    });
    const second = await sent(foxer.id, {
      terms: { ...TERMS, platformCommissionPercent: "20" },
    });
    const stale = await accept(foxer, second.id, first.hash);
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe("AGREEMENT_CHANGED");
    expect(await statusOf(second.id)).toBe("awaiting_acceptance");
    // The withdrawn one can't be accepted either, even with its own hash.
    expect((await accept(foxer, first.id, first.hash)).status).toBe(409);
    expect(
      await prisma.agreementSignature.count({
        where: { signerId: foxer.id },
      }),
    ).toBe(0);
  });

  it("answers 404 to anyone else", async () => {
    const foxer = await person("user");
    const other = await person("user");
    const { id, hash } = await sent(foxer.id);
    expect((await call(other, "get", `${MINE}/${id}`)).status).toBe(404);
    expect((await accept(other, id, hash)).status).toBe(404);
    expect((await call(other, "post", `${MINE}/${id}/decline`)).status).toBe(
      404,
    );
    expect(await statusOf(id)).toBe("awaiting_acceptance");
  });

  it("can be declined, and then not accepted or countersigned", async () => {
    const foxer = await person("user");
    const { id, hash } = await sent(foxer.id);
    const res = await call(foxer, "post", `${MINE}/${id}/decline`, {
      reason: "Rate too high",
    });
    expect(res.body.data.status).toBe("declined");
    expect((await accept(foxer, id, hash)).status).toBe(409);
    expect((await countersign(signer, id)).status).toBe(409);
  });

  it("lets one of two acceptances at once through", async () => {
    const foxer = await person("user");
    const { id, hash } = await sent(foxer.id);
    const both = await Promise.all([
      accept(foxer, id, hash),
      accept(foxer, id, hash),
    ]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(
      await prisma.agreementSignature.count({ where: { agreementId: id } }),
    ).toBe(1);
  });
});

describe("countersigning", () => {
  it("needs the acceptance first", async () => {
    const foxer = await person("user");
    const { id } = await sent(foxer.id);
    expect((await countersign(signer, id)).status).toBe(409);
  });

  it("needs the permission", async () => {
    const foxer = await person("user");
    const id = await accepted(foxer);
    expect((await countersign(secretary, id)).status).toBe(403);
    expect((await countersign(foxer, id)).status).toBe(403);
    expect((await call(foxer, "get", `${ADMIN}/${id}`)).status).toBe(403);
    expect(await statusOf(id)).toBe("awaiting_countersignature");
  });

  it("needs someone other than the Foxer, and records the attempt", async () => {
    const both = await person("admin");
    const id = await accepted(both);
    const res = await countersign(both, id);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("OWN_AGREEMENT");
    expect(
      await prisma.auditLog.count({
        where: { targetId: id, actorId: both.id, outcome: "refused" },
      }),
    ).toBe(1);
    expect((await countersign(signer, id)).status).toBe(200);
  });

  it("lets one of two countersignatures at once through", async () => {
    const foxer = await person("user");
    const id = await accepted(foxer);
    const both = await Promise.all([
      countersign(admin, id),
      countersign(signer, id),
    ]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(
      await prisma.agreementSignature.count({
        where: { agreementId: id, capacity: "company_representative" },
      }),
    ).toBe(1);
  });
});

describe("one active agreement for each person and role", () => {
  it("refuses a second one, also when both are signed at once", async () => {
    const foxer = await person("user");
    const ids = [await accepted(foxer), await accepted(foxer)];
    const both = await Promise.all(ids.map((id) => countersign(signer, id)));
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(both.find((r) => r.status === 409)!.body.code).toBe(
      "AGREEMENT_ALREADY_ACTIVE",
    );
    expect(
      await prisma.agreement.count({
        where: { userId: foxer.id, status: "active" },
      }),
    ).toBe(1);
  });

  it("replaces the old one when an amendment is signed", async () => {
    const foxer = await person("user");
    const old = await activeFor(foxer);
    const amendment = {
      kind: "amendment",
      previousAgreementId: old,
      terms: { ...TERMS, platformCommissionPercent: "8" },
    };
    const next = await accepted(foxer, amendment);
    // The old one stays in force until the new one is signed by both.
    expect(await statusOf(old)).toBe("active");
    expect((await countersign(signer, next)).status).toBe(200);
    expect(await statusOf(old)).toBe("superseded");
    expect(await statusOf(next)).toBe("active");
    // And the old one can't be amended again.
    expect((await prepare(foxer.id, amendment)).status).toBe(409);
  });

  it("won't end a running agreement for a renewal that starts later", async () => {
    const foxer = await person("user");
    const old = await activeFor(foxer);
    const next = await accepted(foxer, {
      kind: "renewal",
      previousAgreementId: old,
      effectiveAt: inDays(10),
    });
    const res = await countersign(signer, next);
    expect(res.body.code).toBe("NOT_YET_EFFECTIVE");
    expect(await statusOf(old)).toBe("active");
  });

  it("refuses to amend someone else's agreement", async () => {
    const old = await activeFor(await person("user"));
    const res = await prepare((await person("user")).id, {
      kind: "amendment",
      previousAgreementId: old,
    });
    expect(res.status).toBe(404);
  });
});

describe("the end of an agreement", () => {
  it("expires at its end date, and can then be renewed", async () => {
    const foxer = await person("user");
    const old = await activeFor(foxer, { expiresAt: inDays(5) });
    await AgreementSvc.expireDue();
    expect(await statusOf(old)).toBe("active");
    await AgreementSvc.expireDue(new Date(Date.now() + 6 * DAY));
    expect(await statusOf(old)).toBe("expired");
    const next = await activeFor(foxer, {
      kind: "renewal",
      previousAgreementId: old,
    });
    expect(await statusOf(next)).toBe("active");
    expect(await statusOf(old)).toBe("expired");
  });

  it("is terminated with a reason, only while active", async () => {
    const id = await activeFor(await person("user"));
    const path = `${ADMIN}/${id}/terminate`;
    expect((await call(admin, "post", path)).status).toBe(400);
    const res = await call(admin, "post", path, { reason: "Fraud" });
    expect(res.body.data.status).toBe("terminated");
    expect(res.body.data.events.at(-1).reason).toBe("Fraud");
    expect((await call(admin, "post", path, { reason: "x" })).status).toBe(409);
  });
});

describe("a signed agreement in raw SQL", () => {
  let id = "";
  beforeAll(async () => {
    id = await activeFor(await person("user"));
  });

  it("can't have its terms, dates, hash or version changed", async () => {
    await expect(
      prisma.$executeRaw`UPDATE agreements SET terms = '{}' WHERE id = ${id}`,
    ).rejects.toThrow(/cannot be changed/);
    await expect(
      prisma.$executeRaw`UPDATE agreements SET "contentHash" = 'x' WHERE id = ${id}`,
    ).rejects.toThrow(/cannot be changed/);
    await expect(
      prisma.$executeRaw`UPDATE agreements SET "expiresAt" = now() + interval '1 day' WHERE id = ${id}`,
    ).rejects.toThrow(/cannot be changed/);
    await expect(
      prisma.$executeRaw`UPDATE agreements SET status = 'terminated', terms = '{}' WHERE id = ${id}`,
    ).rejects.toThrow(/cannot be changed/);
  });

  it("can't go back, be deleted or be truncated", async () => {
    await expect(
      prisma.$executeRaw`UPDATE agreements SET status = 'draft' WHERE id = ${id}`,
    ).rejects.toThrow(/cannot go from active to draft/);
    await expect(
      prisma.$executeRaw`DELETE FROM agreements WHERE id = ${id}`,
    ).rejects.toThrow(/permanent/);
    await expect(
      prisma.$executeRaw`TRUNCATE agreements CASCADE`,
    ).rejects.toThrow(/permanent/);
  });

  it("keeps its signatures and history", async () => {
    await expect(
      prisma.$executeRaw`UPDATE agreement_signatures SET "signerName" = 'x' WHERE "agreementId" = ${id}`,
    ).rejects.toThrow(/permanent/);
    await expect(
      prisma.$executeRaw`DELETE FROM agreement_signatures WHERE "agreementId" = ${id}`,
    ).rejects.toThrow(/permanent/);
    await expect(
      prisma.$executeRaw`UPDATE agreement_events SET reason = 'x' WHERE "agreementId" = ${id}`,
    ).rejects.toThrow(/permanent/);
    await expect(
      prisma.$executeRaw`DELETE FROM agreement_events WHERE "agreementId" = ${id}`,
    ).rejects.toThrow(/permanent/);
  });

  it("can't be made active without the signatures", async () => {
    const foxer = await person("user");
    const { id: open } = await sent(foxer.id);
    await expect(
      prisma.$executeRaw`UPDATE agreements SET status = 'awaiting_countersignature' WHERE id = ${open}`,
    ).rejects.toThrow(/no matching acceptance/);
    const waiting = await accepted(foxer);
    await expect(
      prisma.$executeRaw`UPDATE agreements SET status = 'active' WHERE id = ${waiting}`,
    ).rejects.toThrow(/no matching countersignature/);
  });
});

describe("deleting the account", () => {
  it("goes through, and leaves the signed agreement as it was", async () => {
    const foxer = await person("user");
    const id = await activeFor(foxer);
    const before = await AgreementSvc.get(id);
    await AccountDeletionSvc.anonymize(foxer.id);
    const user = await prisma.user.findUniqueOrThrow({
      where: { id: foxer.id },
    });
    expect(user.deletedAt).not.toBeNull();
    expect(await AgreementSvc.get(id)).toEqual(before);
    expect(before.signatures[0].signerName).not.toBe(user.name);
  });

  it("stops one that was still waiting to be countersigned", async () => {
    const foxer = await person("user");
    const id = await accepted(foxer);
    await AccountDeletionSvc.anonymize(foxer.id);
    const res = await countersign(signer, id);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("ACCOUNT_DELETED");
    expect((await prepare(foxer.id)).status).toBe(404);
  });

  it("doesn't stop the row being removed either", async () => {
    const foxer = await person("user");
    const id = await activeFor(foxer);
    await prisma.user.delete({ where: { id: foxer.id } });
    expect(await statusOf(id)).toBe("active");
  });
});
