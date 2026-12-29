import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import app from "../src/app";
import AccountDeletionSvc from "../src/modules/account-deletion/account-deletion.service";
import AgreementRepo from "../src/modules/agreement/agreement.repository";
import AgreementSvc from "../src/modules/agreement/agreement.service";
import { EVENT_FOXER_DRAFT } from "../src/modules/agreement/event-foxer.draft";
import PayoutEligibilityRepo from "../src/modules/payout/payout-eligibility.repository";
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
  name: string;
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
  const name = `Person ${people.length}`;
  const { id } = await prisma.user.create({
    data: {
      email,
      password: "pw",
      name,
      systemRole,
    },
  });
  people.push(id);
  return {
    id,
    name,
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

async function publishVersion() {
  const made = await call(admin, "post", `${ADMIN}/template-versions`, {
    role: "eventFoxer",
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

/** The deadline is fixed once sent, so only a superuser can move it. */
const passDeadline = (ids: string[]) =>
  prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
    await tx.agreement.updateMany({
      where: { id: { in: ids } },
      data: { signBy: new Date(Date.now() - 1000) },
    });
  });

const setDeadline = (id: string, signBy: Date) =>
  prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
    await tx.agreement.update({ where: { id }, data: { signBy } });
  });

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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

  it.each(["venueFoxer", "providerFoxer", "investor"])(
    "makes the standard text for %s as a draft that can't be published yet",
    async (role) => {
      const path = `${ADMIN}/template-versions`;
      const res = await call(admin, "post", path, { role });
      expect(res.status).toBe(201);
      const { id, clauses } = res.body.data;
      const text = JSON.stringify(clauses);
      expect(text).toContain("[TO BE DECIDED");
      expect(text).not.toContain("Event Foxer role");
      const published = await call(admin, "post", `${path}/${id}/publish`);
      expect(published.status).toBe(422);
    },
  );

  it("has no agreement for a Coordinator", async () => {
    const path = `${ADMIN}/template-versions`;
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

  it("won't publish with a required term missing or optional", async () => {
    const made = await call(admin, "post", `${ADMIN}/template-versions`, {
      role: "eventFoxer",
      ...CONTENT,
      termsDefinition: CONTENT.termsDefinition.map((t) =>
        t.key === "payoutDays" ? { ...t, required: false } : t,
      ),
    });
    const res = await call(
      admin,
      "post",
      `${ADMIN}/template-versions/${made.body.data.id}/publish`,
    );
    expect(res.body.code).toBe("TERMS_MISSING");
    expect(res.body.details.missing).toEqual(["payoutDays"]);
  });

  it.each(["venueFoxer", "providerFoxer", "investor"])(
    "won't publish for %s before its requirements are decided",
    async (role) => {
      const made = await call(admin, "post", `${ADMIN}/template-versions`, {
        role,
        ...CONTENT,
      });
      const res = await call(
        admin,
        "post",
        `${ADMIN}/template-versions/${made.body.data.id}/publish`,
      );
      expect(res.status).toBe(422);
      expect(res.body.code).toBe("REQUIREMENTS_UNDEFINED");
    },
  );

  it("answers 400 to a NUL or half a surrogate pair", async () => {
    for (const bad of ["a\u0000b", "a\ud800b"]) {
      const version = await call(admin, "post", `${ADMIN}/template-versions`, {
        role: "eventFoxer",
        ...CONTENT,
        title: bad,
      });
      expect(version.status).toBe(400);
      const foxer = await person("user");
      const terms = { ...TERMS, specialConditions: bad };
      expect((await prepare(foxer.id, { terms })).status).toBe(400);
    }
  });

  it("retires the version it replaces, and one of two at once is published last", async () => {
    const [a, b] = await Promise.all([publishVersion(), publishVersion()]);
    const rows = await prisma.agreementTemplateVersion.findMany({
      where: { id: { in: [a, b] } },
    });
    expect(rows.map((r) => r.status).sort()).toEqual(["published", "retired"]);
    expect(rows[0].version).not.toBe(rows[1].version);
    versionId = rows.find((r) => r.status === "published")!.id;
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
    const sentNotice = await prisma.notification.findFirstOrThrow({
      where: { userId: foxer.id, type: "FOXER_AGREEMENT_SENT" },
      orderBy: { createdAt: "desc" },
    });
    expect(sentNotice.metadata).toMatchObject({
      agreementId: id,
      link: `/user/agreements/${id}`,
    });

    const shown = (await call(foxer, "get", `${MINE}/${id}`)).body.data;
    expect(shown.document.terms.platformCommissionPercent).toBe("10.00");
    expect(shown.document.clauses).toEqual(CONTENT.clauses);
    expect(shown.document.partyName).toBe(foxer.name);
    const done = await accept(foxer, id, shown.contentHash);
    expect(done.body.data.status).toBe("awaiting_countersignature");

    const signed = await countersign(signer, id);
    expect(signed.status).toBe(200);
    expect(signed.body.data.status).toBe("active");
    expect(signed.body.data.document.templateVersionId).toBe(versionId);
    const countersignedNotice = await prisma.notification.findFirstOrThrow({
      where: { userId: foxer.id, type: "FOXER_AGREEMENT_COUNTERSIGNED" },
      orderBy: { createdAt: "desc" },
    });
    expect(countersignedNotice.metadata).toMatchObject({
      agreementId: id,
      link: `/user/agreements/${id}`,
    });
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
      ["agreement.accept", foxer.id],
      ["agreement.countersign", signer.id],
    ]);
  });

  it("lets the Foxer and an agreement administrator download the same signed PDF", async () => {
    const foxer = await person("user");
    const id = await activeFor(foxer);
    const foxerPdf = await request(app)
      .get(`${MINE}/${id}/pdf`)
      .set("Authorization", `Bearer ${foxer.token}`);
    const adminPdf = await request(app)
      .get(`${ADMIN}/${id}/pdf`)
      .set("Authorization", `Bearer ${admin.token}`);
    expect(foxerPdf.status).toBe(200);
    expect(foxerPdf.headers["content-type"]).toContain("application/pdf");
    expect(foxerPdf.body.subarray(0, 5).toString()).toBe("%PDF-");
    expect(adminPdf.status).toBe(200);
    expect(adminPdf.body.subarray(0, 5).toString()).toBe("%PDF-");
    const other = await person("user");
    const refused = await request(app)
      .get(`${MINE}/${id}/pdf`)
      .set("Authorization", `Bearer ${other.token}`);
    expect(refused.status).toBe(404);
  });

  it("refuses a PDF when the document no longer matches its stored hash", async () => {
    const foxer = await person("user");
    const id = await activeFor(foxer);
    const document = await AgreementSvc.getMine(id, foxer.id);
    vi.spyOn(AgreementSvc, "getMine").mockResolvedValueOnce({
      ...document,
      document: { ...document.document, title: "Tampered title" },
    });
    const response = await request(app)
      .get(`${MINE}/${id}/pdf`)
      .set("Authorization", `Bearer ${foxer.token}`);
    expect(response.status).toBe(400);
    expect(response.body.code).toBe("AGREEMENT_CHANGED");
  });

  it("returns a sanitized 500 when PDF generation has an unexpected failure", async () => {
    const foxer = await person("user");
    const id = await activeFor(foxer);
    vi.spyOn(AgreementSvc, "getMine").mockRejectedValueOnce(
      new Error("secret internal database path"),
    );
    const response = await request(app)
      .get(`${MINE}/${id}/pdf`)
      .set("Authorization", `Bearer ${foxer.token}`);
    expect(response.status).toBe(500);
    expect(response.body.message).toBe("Could not generate the agreement PDF.");
    expect(JSON.stringify(response.body)).not.toContain(
      "secret internal database path",
    );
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
    const withdrawalNotice = await prisma.notification.findFirstOrThrow({
      where: { userId: foxer.id, type: "FOXER_AGREEMENT_WITHDRAWN" },
      orderBy: { createdAt: "desc" },
    });
    expect(withdrawalNotice.metadata).toMatchObject({
      agreementId: first.id,
      link: `/user/agreements/${first.id}`,
    });
    const second = await sent(foxer.id, {
      terms: { ...TERMS, platformCommissionPercent: "20" },
    });
    const stale = await accept(foxer, second.id, first.hash);
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe("AGREEMENT_CHANGED");
    expect(await statusOf(second.id)).toBe("awaiting_acceptance");
    const old = await call(foxer, "get", `${MINE}/${first.id}`);
    expect(old.body.data).toMatchObject({
      status: "withdrawn",
      reason: "Wrong rate",
    });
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
    expect(
      await prisma.auditLog.count({
        where: {
          targetId: id,
          actorId: foxer.id,
          action: "agreement.decline",
        },
      }),
    ).toBe(1);
  });

  it("lets the person take an acceptance back until it is countersigned", async () => {
    const foxer = await person("user");
    const id = await accepted(foxer);
    const res = await call(foxer, "post", `${MINE}/${id}/decline`);
    expect(res.body.data.status).toBe("declined");
    expect((await countersign(signer, id)).status).toBe(409);
    // What they signed stays on record.
    expect(res.body.data.signatures).toHaveLength(1);

    const active = await activeFor(foxer);
    const late = await call(foxer, "post", `${MINE}/${active}/decline`);
    expect(late.status).toBe(409);
    expect(await statusOf(active)).toBe("active");
  });

  it("lets only one of a countersignature and taking it back at once win", async () => {
    const foxer = await person("user");
    const id = await accepted(foxer);
    const both = await Promise.all([
      countersign(signer, id),
      call(foxer, "post", `${MINE}/${id}/decline`),
    ]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await statusOf(id)).toBe(
      both[0].status === 200 ? "active" : "declined",
    );
  });

  it("refuses the acceptance when the account's name changed", async () => {
    const foxer = await person("user");
    const { id, hash } = await sent(foxer.id);
    await prisma.user.update({
      where: { id: foxer.id },
      data: { name: "Someone Else" },
    });
    const res = await accept(foxer, id, hash);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("NAME_CHANGED");
    expect(await statusOf(id)).toBe("awaiting_acceptance");
  });

  it("refuses both signatures after the deadline, and then closes it", async () => {
    const foxer = await person("user");
    const { id, hash } = await sent(foxer.id);
    const waiting = await accepted(await person("user"));
    const { signBy } = await AgreementSvc.get(id);
    expect(signBy!.getTime()).toBeGreaterThan(Date.now() + 29 * DAY);
    await passDeadline([id, waiting]);
    expect((await accept(foxer, id, hash)).body.code).toBe(
      "SIGNING_DEADLINE_PASSED",
    );
    expect((await countersign(signer, waiting)).body.code).toBe(
      "SIGNING_DEADLINE_PASSED",
    );
    await AgreementSvc.closeDue();
    expect(await statusOf(id)).toBe("withdrawn");
    expect(await statusOf(waiting)).toBe("withdrawn");
    const seen = await call(foxer, "get", `${MINE}/${id}`);
    expect(seen.body.data.reason).toContain("in time");
  });

  it("can't have something undecided slipped in through a text term", async () => {
    const foxer = await person("user");
    const terms = { ...TERMS, specialConditions: "Fee: [ To  be decided ]" };
    expect((await prepare(foxer.id, { terms })).body.code).toBe(
      "TEXT_UNFINISHED",
    );
    // Written past prepare, it is still caught when sent.
    const id = (await prepare(foxer.id)).body.data.id as string;
    await prisma.agreement.update({ where: { id }, data: { terms } });
    const res = await call(admin, "post", `${ADMIN}/${id}/send`);
    expect(res.body.code).toBe("TEXT_UNFINISHED");
    expect(await statusOf(id)).toBe("draft");
  });

  it("won't send on a replaced version, but still countersigns one sent before", async () => {
    const id = (await prepare((await person("user")).id)).body.data.id;
    const waiting = await accepted(await person("user"));
    versionId = await publishVersion();
    const res = await call(admin, "post", `${ADMIN}/${id}/send`);
    expect(res.body.code).toBe("VERSION_RETIRED");
    expect((await countersign(signer, waiting)).status).toBe(200);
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

describe("an admin who is the Foxer", () => {
  it("can't prepare, send, withdraw or terminate their own agreement", async () => {
    const both = await person("admin");
    const refused = (res: request.Response) => {
      expect(res.status).toBe(403);
      expect(res.body.code).toBe("OWN_AGREEMENT");
    };
    refused(
      await call(both, "post", ADMIN, {
        userId: both.id,
        role: "eventFoxer",
        terms: TERMS,
        effectiveAt: inDays(-1),
      }),
    );
    const reason = { reason: "Mine" };
    const id = (await prepare(both.id)).body.data.id as string;
    refused(await call(both, "post", `${ADMIN}/${id}/send`));
    refused(await call(both, "post", `${ADMIN}/${id}/withdraw`, reason));
    expect(await statusOf(id)).toBe("draft");
    const active = await activeFor(both);
    refused(await call(both, "post", `${ADMIN}/${active}/terminate`, reason));
    expect(await statusOf(active)).toBe("active");
    const audit = await prisma.auditLog.findMany({
      where: { actorId: both.id, outcome: "refused" },
      orderBy: { createdAt: "asc" },
    });
    expect(audit.map((a) => a.action)).toEqual([
      "agreement.prepare",
      "agreement.send",
      "agreement.withdraw",
      "agreement.terminate",
    ]);
  });
});

describe("one active agreement for each person and role", () => {
  it("withdraws their other open agreements when one becomes active", async () => {
    const foxer = await person("user");
    const draft = (await prepare(foxer.id)).body.data.id as string;
    const old = await accepted(foxer);
    const next = await activeFor(foxer);
    expect(await statusOf(draft)).toBe("withdrawn");
    expect(await statusOf(old)).toBe("withdrawn");
    expect((await countersign(signer, old)).status).toBe(409);
    expect(await statusOf(next)).toBe("active");
    const replacementNotice = await prisma.notification.findFirstOrThrow({
      where: {
        userId: foxer.id,
        type: "FOXER_AGREEMENT_REPLACED",
        metadata: { path: ["agreementId"], equals: old },
      },
    });
    expect(replacementNotice.metadata).toMatchObject({
      agreementId: old,
      link: `/user/agreements/${old}`,
    });
    const seen = await call(foxer, "get", `${MINE}/${old}`);
    expect(seen.body.data.reason).toContain("became active");
  });

  it("refuses a second original while one is active", async () => {
    const foxer = await person("user");
    await activeFor(foxer);
    const res = await countersign(signer, await accepted(foxer));
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("AGREEMENT_ALREADY_ACTIVE");
  });

  it("lets one of two signed at once through", async () => {
    const foxer = await person("user");
    const ids = [await accepted(foxer), await accepted(foxer)];
    const both = await Promise.all(ids.map((id) => countersign(signer, id)));
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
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
  it("does not send a draft after its end date passes while waiting for its lock", async () => {
    const foxer = await person("user");
    const made = await prepare(foxer.id, {
      expiresAt: new Date(Date.now() + 2_000).toISOString(),
    });
    const id = made.body.data.id as string;
    let pending: Promise<unknown> | undefined;

    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT id FROM agreements WHERE id = ${id} FOR UPDATE`;
      pending = Promise.resolve(call(admin, "post", `${ADMIN}/${id}/send`));
      await delay(2_200);
    });

    const response = (await pending) as {
      status: number;
      body: { code?: string };
    };
    expect(response.status).toBe(409);
    expect(response.body.code).toBe("AGREEMENT_ENDED");
    expect(await statusOf(id)).toBe("draft");
  });

  it("does not countersign after the deadline passes while waiting for the person-role lock", async () => {
    const foxer = await person("user");
    const id = await accepted(foxer);
    await setDeadline(id, new Date(Date.now() + 2_000));
    let pending: Promise<unknown> | undefined;
    const key = `agreement:${foxer.id}:eventFoxer`;

    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
      pending = Promise.resolve(countersign(signer, id));
      await delay(2_200);
    });

    const response = (await pending) as {
      status: number;
      body: { code?: string };
    };
    expect(response.status).toBe(409);
    expect(response.body.code).toBe("SIGNING_DEADLINE_PASSED");
    expect(await statusOf(id)).toBe("awaiting_countersignature");
  });

  it("distinguishes agreement expiry from a missed signing deadline", async () => {
    const expiringFoxer = await person("user");
    const expiring = await sent(expiringFoxer.id, { expiresAt: inDays(1) });
    await AgreementSvc.closeDue(new Date(Date.now() + 2 * DAY));
    const expiredNotice = await prisma.notification.findFirstOrThrow({
      where: { userId: expiringFoxer.id, type: "FOXER_AGREEMENT_EXPIRED" },
    });
    expect(expiredNotice.metadata).toMatchObject({
      agreementId: expiring.id,
      link: `/user/agreements/${expiring.id}`,
    });
    expect(
      (await AgreementSvc.getMine(expiring.id, expiringFoxer.id)).reason,
    ).toBe("Agreement reached its end date before signing was complete.");

    const lateFoxer = await person("user");
    const late = await sent(lateFoxer.id);
    await passDeadline([late.id]);
    await AgreementSvc.closeDue();
    const missedNotice = await prisma.notification.findFirstOrThrow({
      where: {
        userId: lateFoxer.id,
        type: "FOXER_AGREEMENT_SIGNING_DEADLINE_MISSED",
      },
    });
    expect(missedNotice.metadata).toMatchObject({
      agreementId: late.id,
      link: `/user/agreements/${late.id}`,
    });
  });

  it("expires at its end date, and can then be renewed", async () => {
    const foxer = await person("user");
    const old = await activeFor(foxer, { expiresAt: inDays(5) });
    await AgreementSvc.closeDue();
    expect(await statusOf(old)).toBe("active");
    await AgreementSvc.closeDue(new Date(Date.now() + 6 * DAY));
    expect(await statusOf(old)).toBe("expired");
    const next = await activeFor(foxer, {
      kind: "renewal",
      previousAgreementId: old,
    });
    expect(await statusOf(next)).toBe("active");
    expect(await statusOf(old)).toBe("expired");
  });

  it("closes an unsigned one past its end date, and goes on after a bad row", async () => {
    const end = { expiresAt: inDays(5) };
    const bad = await activeFor(await person("user"), end);
    const unsigned = (await sent((await person("user")).id, end)).id;
    const active = await activeFor(await person("user"), end);
    const move = AgreementRepo.move.bind(AgreementRepo);
    const failing = vi
      .spyOn(AgreementRepo, "move")
      .mockImplementation(async (tx, id, ...rest) => {
        if (id === bad) throw new Error("bad row");
        return move(tx, id, ...rest);
      });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await AgreementSvc.closeDue(new Date(Date.now() + 6 * DAY));
    } finally {
      failing.mockRestore();
      logged.mockRestore();
    }
    expect(await statusOf(bad)).toBe("active");
    expect(await statusOf(unsigned)).toBe("withdrawn");
    expect(await statusOf(active)).toBe("expired");
  });

  it("is terminated with a reason, only while active", async () => {
    const foxer = await person("user");
    const id = await activeFor(foxer);
    const path = `${ADMIN}/${id}/terminate`;
    expect((await call(admin, "post", path)).status).toBe(400);
    const res = await call(admin, "post", path, { reason: "Fraud" });
    expect(res.body.data.status).toBe("terminated");
    expect(res.body.data.events.at(-1).reason).toBe("Fraud");
    const seen = await call(foxer, "get", `${MINE}/${id}`);
    expect(seen.body.data.reason).toBe("Fraud");
    const notice = await prisma.notification.findFirstOrThrow({
      where: { userId: foxer.id, type: "FOXER_AGREEMENT_TERMINATED" },
      orderBy: { createdAt: "desc" },
    });
    expect(notice.metadata).toMatchObject({
      agreementId: id,
      link: `/user/agreements/${id}`,
    });
    expect((await call(admin, "post", path, { reason: "x" })).status).toBe(409);
  });

  it("records a Foxer's dispute and an admin decision without changing the agreement", async () => {
    const foxer = await person("user");
    const id = await activeFor(foxer);
    await call(admin, "post", `${ADMIN}/${id}/terminate`, {
      reason: "Ended relationship",
    });

    const opened = await call(foxer, "post", `${MINE}/${id}/disputes`, {
      category: "payment",
      statement: "I dispute the final accounting under this agreement.",
    });
    expect(opened.status).toBe(201);
    expect(opened.body.data.status).toBe("open");
    expect(opened.body.data.events).toHaveLength(1);

    const listed = await call(foxer, "get", `${MINE}/${id}/disputes`);
    expect(
      listed.body.data.items.map((item: { id: string }) => item.id),
    ).toContain(opened.body.data.id);
    expect(
      (await call(await person("user"), "get", `${MINE}/${id}/disputes`))
        .status,
    ).toBe(404);

    const decided = await call(
      admin,
      "post",
      `${ADMIN}/disputes/${opened.body.data.id}/resolve`,
      {
        decision:
          "The accounting was corrected and both parties were notified.",
      },
    );
    expect(decided.status).toBe(200);
    expect(decided.body.data).toMatchObject({
      status: "resolved",
      decision: "The accounting was corrected and both parties were notified.",
      decidedById: admin.id,
    });
    expect(
      decided.body.data.events.map(
        (event: { toStatus: string }) => event.toStatus,
      ),
    ).toEqual(["open", "resolved"]);
    expect(
      decided.body.data.events.map((event: { type: string }) => event.type),
    ).toEqual(["opened", "decided"]);
    expect(
      (
        await call(
          admin,
          "post",
          `${ADMIN}/disputes/${opened.body.data.id}/dismiss`,
          {
            decision: "A second decision must not replace the first.",
          },
        )
      ).status,
    ).toBe(409);
    expect(await statusOf(id)).toBe("terminated");
  });

  it("lets the company open a case, but not on its own agreement", async () => {
    const foxer = await person("user");
    const id = await activeFor(foxer);
    const opened = await call(admin, "post", `${ADMIN}/${id}/disputes`, {
      category: "payment",
      statement: "Review requested for a reported breach.",
    });
    expect(opened.status).toBe(201);
    expect(
      (await call(admin, "get", `${ADMIN}/disputes?status=open`)).body.data
        .items,
    ).toHaveLength(1);

    const adminFoxer = await person("admin");
    const own = await activeFor(adminFoxer);
    const refused = await call(adminFoxer, "post", `${ADMIN}/${own}/disputes`, {
      category: "payment",
      statement: "This must be refused.",
    });
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe("OWN_AGREEMENT");
  });

  it("keeps the opening statement and decision history permanent", async () => {
    const foxer = await person("user");
    const agreementId = await activeFor(foxer);
    const opened = await call(
      foxer,
      "post",
      `${MINE}/${agreementId}/disputes`,
      {
        category: "payment",
        statement: "A permanent statement.",
      },
    );
    const disputeId = opened.body.data.id as string;
    const eventId = opened.body.data.events[0].id as string;

    await expect(
      prisma.$executeRaw`UPDATE agreement_disputes SET statement = 'changed' WHERE id = ${disputeId}`,
    ).rejects.toThrow(/cannot be changed/);
    await expect(
      prisma.$executeRaw`DELETE FROM agreement_dispute_events WHERE id = ${eventId}`,
    ).rejects.toThrow(/permanent/);
  });

  it("needs another admin to decide a dispute an admin opened", async () => {
    const id = await activeFor(await person("user"));
    const opened = await call(admin, "post", `${ADMIN}/${id}/disputes`, {
      category: "conduct",
      statement: "Reported breach.",
    });
    const at = `${ADMIN}/disputes/${opened.body.data.id}`;
    for (const how of ["resolve", "dismiss"]) {
      const own = await call(admin, "post", `${at}/${how}`, { decision: "Me" });
      expect(own.status).toBe(403);
      expect(own.body.code).toBe("DISPUTE_OPENED_BY_YOU");
    }
    const refused = await prisma.auditLog.count({
      where: { targetId: opened.body.data.id, outcome: "refused" },
    });
    expect(refused).toBe(2);
    await expect(
      prisma.$executeRaw`UPDATE agreement_disputes SET status = 'resolved', decision = 'x', "decidedById" = "openedById", "decidedAt" = now() WHERE id = ${opened.body.data.id}`,
    ).rejects.toThrow(/decided_by_another/);
    const other = await person("admin");
    const done = await call(other, "post", `${at}/resolve`, {
      decision: "Checked by someone else.",
    });
    expect(done.status).toBe(200);
    expect(done.body.data.decidedById).toBe(other.id);
  });

  it("allows one open dispute for each category, and any number of others", async () => {
    const foxer = await person("user");
    const id = await activeFor(foxer);
    const open = (category: string, by = foxer, base = MINE) =>
      call(by, "post", `${base}/${id}/disputes`, { category, statement: "x" });
    const both = await Promise.all([open("payment"), open("payment")]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
    expect((await open("payment", admin, ADMIN)).body.code).toBe(
      "AGREEMENT_DISPUTE_OPEN",
    );
    for (const c of ["service_delivery", "conduct", "termination", "other"]) {
      expect((await open(c)).status).toBe(201);
    }
    expect((await open("made_up")).status).toBe(400);
    const first = both.find((r) => r.status === 201)!.body.data.id;
    await call(admin, "post", `${ADMIN}/disputes/${first}/dismiss`, {
      decision: "No breach.",
    });
    expect((await open("payment")).status).toBe(201);
  });

  it("holds only this Foxer's payout for the booking until it is decided", async () => {
    const foxer = await person("user");
    const stranger = await person("user");
    const id = await activeFor(foxer);
    const asset = await prisma.asset.create({
      data: {
        ownerId: foxer.id,
        name: `Dispute ${runId}`,
        description: "x",
        price: 1000,
        billingRate: "daily",
        category: "led_screens",
        quantity: 9,
      },
    });
    const gear = () =>
      prisma.assetBooking.create({
        data: {
          assetId: asset.id,
          userId: stranger.id,
          startDate: new Date(Date.now() - 10 * DAY),
          endDate: new Date(Date.now() - 9 * DAY),
          totalAmount: 1000,
          paymentStatus: "paid",
          status: "completed",
        },
      });
    const [booking, untouched] = [await gear(), await gear()];
    const payout = await prisma.payout.create({
      data: {
        providerId: foxer.id,
        sourceType: "event_asset_transaction",
        sourceId: booking.id,
        allocationAmount: 1000,
        payoutAmount: 1000,
      },
    });
    const refund = await prisma.refund.create({
      data: { assetBookingId: booking.id, amount: 200, status: "succeeded" },
    });
    try {
      const open = (path: string, by: Person, bookingId: string) =>
        call(by, "post", path, {
          category: "payment",
          statement: "Paid too little.",
          bookingId,
        });
      const mine = `${MINE}/${id}/disputes`;
      expect((await open(mine, foxer, randomUUID())).status).toBe(404);
      const other = await activeFor(stranger);
      expect(
        (await open(`${MINE}/${other}/disputes`, stranger, booking.id)).status,
      ).toBe(404);

      const delay = async (providerId: string, sourceId: string) =>
        (
          await PayoutEligibilityRepo.of({
            providerId,
            sourceType: "event_asset_transaction",
            sourceId,
          })
        ).delay;
      expect(await delay(foxer.id, booking.id)).toBeNull();
      const opened = await open(mine, foxer, booking.id);
      expect(opened.status).toBe(201);
      expect((await open(mine, foxer, booking.id)).status).toBe(409);
      expect((await open(mine, foxer, untouched.id)).status).toBe(201);
      expect(await delay(foxer.id, booking.id)).toBe("agreement_disputed");
      expect(await delay(stranger.id, booking.id)).toBeNull();

      const at = `${ADMIN}/disputes/${opened.body.data.id}`;
      const adjust = (body: object) =>
        call(admin, "post", `${at}/adjustments`, { note: "Settled", ...body });
      expect((await adjust({})).status).toBe(400);
      expect(
        (await adjust({ refundId: refund.id, payoutId: payout.id })).status,
      ).toBe(400);
      expect((await adjust({ refundId: randomUUID() })).status).toBe(404);
      expect((await adjust({ refundId: refund.id })).status).toBe(201);
      const adjusted = await adjust({ payoutId: payout.id });
      expect(
        adjusted.body.data.events.map((e: { type: string; amount: string }) => [
          e.type,
          e.amount && Number(e.amount),
        ]),
      ).toEqual([
        ["opened", null],
        ["adjustment", 200],
        ["adjustment", 1000],
      ]);
      expect(
        await prisma.payout.findUniqueOrThrow({ where: { id: payout.id } }),
      ).toEqual(payout);

      await call(admin, "post", `${at}/resolve`, { decision: "Settled." });
      expect(await delay(foxer.id, booking.id)).toBeNull();
      expect(await delay(foxer.id, untouched.id)).toBe("agreement_disputed");
    } finally {
      await prisma.payout.deleteMany({ where: { id: payout.id } });
      await prisma.refund.deleteMany({ where: { id: refund.id } });
      await prisma.assetBooking.deleteMany({ where: { assetId: asset.id } });
      await prisma.asset.deleteMany({ where: { id: asset.id } });
    }
  });

  it("takes evidence from both sides while it is open, and from nobody else", async () => {
    const foxer = await person("user");
    const id = await activeFor(foxer);
    const opened = await call(foxer, "post", `${MINE}/${id}/disputes`, {
      category: "termination",
      statement: "Notice was too short.",
    });
    const disputeId = opened.body.data.id;
    const mine = `${MINE}/${id}/disputes/${disputeId}/evidence`;
    const theirs = `${ADMIN}/disputes/${disputeId}`;
    const note = { note: "The email of 3 December." };
    expect((await call(foxer, "post", mine, note)).status).toBe(201);
    const added = await call(admin, "post", `${theirs}/evidence`, note);
    expect(
      added.body.data.events.map((e: { type: string; actorId: string }) => [
        e.type,
        e.actorId,
      ]),
    ).toEqual([
      ["opened", foxer.id],
      ["evidence", foxer.id],
      ["evidence", admin.id],
    ]);
    const stranger = await person("user");
    expect((await call(stranger, "post", mine, note)).status).toBe(404);
    expect((await call(foxer, "post", `${theirs}/evidence`, note)).status).toBe(
      403,
    );
    const own = await activeFor(stranger);
    expect(
      (
        await call(
          stranger,
          "post",
          `${MINE}/${own}/disputes/${disputeId}/evidence`,
          note,
        )
      ).status,
    ).toBe(404);
    await call(admin, "post", `${theirs}/resolve`, { decision: "Agreed." });
    const late = await call(foxer, "post", mine, note);
    expect(late.status).toBe(409);
    expect(late.body.code).toBe("AGREEMENT_DISPUTE_CLOSED");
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

  it("takes no signature that doesn't match its agreement", async () => {
    const foxer = await person("user");
    const { id: open, hash } = await sent(foxer.id);
    const insert = (over: object) =>
      prisma.agreementSignature.create({
        data: {
          agreementId: open,
          signerId: foxer.id,
          signerName: foxer.name,
          capacity: "foxer",
          contentHash: hash,
          ...over,
        },
      });
    const asCompany = { capacity: "company_representative" };
    for (const over of [
      { contentHash: "0".repeat(64) },
      { signerId: signer.id },
      { signerName: "Someone Else" },
      // Not accepted yet.
      { ...asCompany, signerId: signer.id },
    ]) {
      await expect(insert(over)).rejects.toThrow(/does not match/);
    }
    expect((await accept(foxer, open, hash)).status).toBe(200);
    // The Foxer can't sign for the company, or sign again.
    await expect(insert(asCompany)).rejects.toThrow(/does not match/);
    await expect(insert({})).rejects.toThrow(/does not match/);
  });

  it("must fit its template's role and the agreement it replaces", async () => {
    const data = {
      userId: (await person("user")).id,
      role: "eventFoxer" as const,
      templateVersionId: versionId,
      terms: {},
      effectiveAt: new Date(),
      createdById: admin.id,
    };
    await expect(
      prisma.agreement.create({ data: { ...data, role: "investor" } }),
    ).rejects.toThrow(/not for this role/);
    // `id` is another person's.
    await expect(
      prisma.agreement.create({
        data: { ...data, kind: "amendment", previousAgreementId: id },
      }),
    ).rejects.toThrow(/previous agreement/);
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

describe("the admin's list", () => {
  it("shows who hasn't accepted, by role and state, with names", async () => {
    const waiting = await person("user");
    const done = await person("user");
    const { id } = await sent(waiting.id);
    const other = await accepted(done);
    const list = async (query: string) =>
      (await call(admin, "get", `${ADMIN}?limit=100&${query}`)).body.data;
    const open = await list("role=eventFoxer&status=awaiting_acceptance");
    const row = open.items.find((a: { id: string }) => a.id === id);
    expect(row.person).toMatchObject({
      name: waiting.name,
      email: waiting.email,
    });
    expect(row.signBy).toBeTruthy();
    expect(open.items.some((a: { id: string }) => a.id === other)).toBe(false);
    expect((await list("role=investor")).items).toEqual([]);
    expect((await call(admin, "get", `${ADMIN}?status=bogus`)).status).toBe(
      400,
    );
  });

  it("names the person and who did each step", async () => {
    const foxer = await person("user");
    const id = await activeFor(foxer);
    const { data } = (await call(admin, "get", `${ADMIN}/${id}`)).body;
    expect(data.person.name).toBe(foxer.name);
    expect(data.events.map((e: { actorName: string }) => e.actorName)).toEqual([
      admin.name,
      admin.name,
      foxer.name,
      signer.name,
    ]);
    // The person's own view carries no one's account details.
    const mine = (await call(foxer, "get", MINE)).body.data.items[0];
    expect(mine).not.toHaveProperty("person");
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
    // Only the live account names around the record change.
    const record = ({ person: _, events, ...rest }: typeof before) => ({
      ...rest,
      events: events.map(({ actorName: __, ...e }) => e),
    });
    const after = await AgreementSvc.get(id);
    expect(record(after)).toEqual(record(before));
    expect(after.person?.name).toBe("Deleted User");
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
