import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { prisma } from "../src/utils/prisma";
import { createTestToken } from "./setup";
import app from "../src/app";

/**
 * D6 (owner approval, 2026-12-15): every admin rejection of a listing or an
 * application needs a reason the applicant reads. Trimmed, 10 to 1,000
 * characters, refused with a 400 otherwise; stored where the applicant sees
 * it, and in the decision's audit record. Approvals are unchanged.
 */
describe("a rejection needs a reason (D6)", () => {
  const run = Math.random().toString(36).slice(2, 9);
  let admin: { id: string; email: string };
  let ordinary: { id: string; email: string };
  let owner: { id: string; email: string };
  let fileId: string;
  const made: Record<string, string[]> = {};
  const auth = (user: typeof admin, role: "admin" | "user") =>
    `Bearer ${createTestToken(user.id, user.email, [], role)}`;
  const keep = (kind: string, id: string) => {
    (made[kind] ??= []).push(id);
    return id;
  };

  type Row = { status: string | null; rejectionReason: string | null };
  type Case = {
    name: string;
    make: () => Promise<string>;
    reject: (id: string) => string;
    body: (reason?: unknown) => Record<string, unknown>;
    read: (id: string) => Promise<Row>;
    rejectedStatus: string;
  };

  const cases: Case[] = [
    {
      name: "venue",
      make: async () =>
        keep(
          "venue",
          (
            await prisma.venue.create({
              data: {
                mayorId: owner.id,
                category: "indoor",
                name: `D6 venue ${run}`,
                description: "d6 fixture",
                capacity: 10,
                price: 1000,
                billingRate: "daily",
                address: "1 Test Street",
                city: "Manila",
                country: "Philippines",
                status: "pending",
              },
            })
          ).id,
        ),
      reject: (id) => `/api/v1/admin/venues/${id}/reject`,
      body: (reason) => ({ reason }),
      read: (id) =>
        prisma.venue.findUniqueOrThrow({
          where: { id },
          select: { status: true, rejectionReason: true },
        }),
      rejectedStatus: "archived",
    },
    {
      name: "gear",
      make: async () =>
        keep(
          "asset",
          (
            await prisma.asset.create({
              data: {
                ownerId: owner.id,
                category: "equipment",
                name: `D6 speaker ${run}`,
                description: "d6 fixture",
                quantity: 1,
                price: 500,
                billingRate: "daily",
                status: "pending",
              },
            })
          ).id,
        ),
      reject: (id) => `/api/v1/admin/assets/${id}/reject`,
      body: (reason) => ({ reason }),
      read: (id) =>
        prisma.asset.findUniqueOrThrow({
          where: { id },
          select: { status: true, rejectionReason: true },
        }),
      rejectedStatus: "rejected",
    },
    {
      name: "service",
      make: async () =>
        keep(
          "service",
          (
            await prisma.service.create({
              data: {
                ownerId: owner.id,
                category: "entertainment",
                name: `D6 DJ ${run}`,
                description: "d6 fixture",
                price: 100,
                billingRate: "hourly",
                status: "pending",
              },
            })
          ).id,
        ),
      reject: (id) => `/api/v1/admin/services/${id}/reject`,
      body: (reason) => ({ reason }),
      read: (id) =>
        prisma.service.findUniqueOrThrow({
          where: { id },
          select: { status: true, rejectionReason: true },
        }),
      rejectedStatus: "rejected",
    },
    {
      name: "package",
      make: async () =>
        keep(
          "template",
          (
            await prisma.eventTemplate.create({
              data: {
                ownerId: owner.id,
                name: `D6 package ${run}`,
                description: "d6 fixture",
                category: "corporate",
                status: "pending",
              },
            })
          ).id,
        ),
      reject: (id) => `/api/v1/admin/event-templates/${id}/reject`,
      body: (reason) => ({ reason }),
      read: (id) =>
        prisma.eventTemplate.findUniqueOrThrow({
          where: { id },
          select: { status: true, rejectionReason: true },
        }),
      rejectedStatus: "rejected",
    },
    {
      name: "event request",
      make: async () =>
        keep(
          "event",
          (
            await prisma.event.create({
              data: {
                clientId: owner.id,
                organizerId: owner.id,
                name: `D6 event ${run}`,
                description: "d6 fixture",
                eventCategory: "corporate",
                startAt: new Date(Date.now() + 7 * 86_400_000),
                endAt: new Date(Date.now() + 7 * 86_400_000 + 3_600_000),
                guestCount: 2,
                totalAmount: 1000,
                requestStatus: "pending",
              },
            })
          ).id,
        ),
      reject: (id) => `/api/v1/admin/events/${id}/reject`,
      body: (reason) => ({ reason }),
      read: async (id) => {
        const e = await prisma.event.findUniqueOrThrow({
          where: { id },
          select: { requestStatus: true, rejectionReason: true },
        });
        return { status: e.requestStatus, rejectionReason: e.rejectionReason };
      },
      rejectedStatus: "rejected",
    },
    {
      name: "role application",
      make: async () =>
        keep(
          "roleRequest",
          (
            await prisma.roleRequest.create({
              data: { userId: owner.id, roleType: "eventFoxer" },
            })
          ).id,
        ),
      reject: (id) => `/api/v1/role-requests/review/${id}`,
      body: (rejectionReason) => ({ status: "rejected", rejectionReason }),
      read: (id) =>
        prisma.roleRequest.findUniqueOrThrow({
          where: { id },
          select: { status: true, rejectionReason: true },
        }),
      rejectedStatus: "rejected",
    },
    {
      name: "identity check",
      // One identity check per person, so each fixture has its own.
      make: async () => {
        const person = await prisma.user.create({
          data: {
            email: `d6_idv_${Math.random().toString(36).slice(2)}_${run}@test.com`,
            password: "pw",
            name: "ID applicant",
          },
        });
        keep("idvUser", person.id);
        return keep(
          "idv",
          (
            await prisma.identityVerification.create({
              data: { userId: person.id, idType: "passport", idFileId: fileId },
            })
          ).id,
        );
      },
      reject: (id) => `/api/v1/identity-verification/${id}/review`,
      body: (reason) => ({ decision: "rejected", reason }),
      read: (id) =>
        prisma.identityVerification.findUniqueOrThrow({
          where: { id },
          select: { status: true, rejectionReason: true },
        }),
      rejectedStatus: "rejected",
    },
  ];

  beforeAll(async () => {
    const makeUser = (name: string, systemRole: "admin" | "user") =>
      prisma.user.create({
        data: {
          email: `d6_${name}_${run}@test.com`,
          password: "pw",
          name,
          isEmailVerified: true,
          systemRole,
        },
        select: { id: true, email: true },
      });
    [admin, ordinary, owner] = await Promise.all([
      makeUser("admin", "admin"),
      makeUser("ordinary", "user"),
      makeUser("owner", "user"),
    ]);
    fileId = (
      await prisma.file.create({
        data: { url: "test/id.webp", name: "id.webp", type: "image/webp" },
        select: { id: true },
      })
    ).id;
  });

  afterAll(async () => {
    const all = Object.values(made).flat();
    await prisma.auditLog.deleteMany({ where: { targetId: { in: all } } });
    await prisma.venue.deleteMany({ where: { id: { in: made.venue ?? [] } } });
    await prisma.asset.deleteMany({ where: { id: { in: made.asset ?? [] } } });
    await prisma.service.deleteMany({
      where: { id: { in: made.service ?? [] } },
    });
    await prisma.eventTemplate.deleteMany({
      where: { id: { in: made.template ?? [] } },
    });
    await prisma.event.deleteMany({ where: { id: { in: made.event ?? [] } } });
    await prisma.roleRequest.deleteMany({
      where: { id: { in: made.roleRequest ?? [] } },
    });
    await prisma.identityVerification.deleteMany({
      where: { id: { in: made.idv ?? [] } },
    });
    await prisma.file.deleteMany({ where: { id: fileId } });
    const users = [admin.id, ordinary.id, owner.id, ...(made.idvUser ?? [])];
    await prisma.notification.deleteMany({ where: { userId: { in: users } } });
    await prisma.user.deleteMany({ where: { id: { in: users } } });
  });

  const VALID = "  The photos are blurry: upload clear ones.  ";
  const BAD: { label: string; reason: unknown; code: string }[] = [
    { label: "missing", reason: undefined, code: "REJECTION_REASON_REQUIRED" },
    {
      label: "whitespace only",
      reason: "   \n\t  ",
      code: "REJECTION_REASON_REQUIRED",
    },
    {
      label: "9 characters after trimming",
      reason: "  123456789  ",
      code: "REJECTION_REASON_REQUIRED",
    },
    {
      label: "over 1,000 characters",
      reason: "x".repeat(1001),
      code: "REJECTION_REASON_TOO_LONG",
    },
    // Not text at all: never coerced into a reason.
    {
      label: "a number",
      reason: 12345678901,
      code: "REJECTION_REASON_REQUIRED",
    },
    {
      label: "an array",
      reason: ["a long enough reason"],
      code: "REJECTION_REASON_REQUIRED",
    },
    {
      label: "an object",
      reason: { text: "a long enough reason" },
      code: "REJECTION_REASON_REQUIRED",
    },
  ];

  for (const c of cases) {
    describe(c.name, () => {
      it("refuses a missing, blank, too short or too long reason, changing nothing", async () => {
        const id = await c.make();
        const before = await c.read(id);
        for (const bad of BAD) {
          const res = await request(app)
            .patch(c.reject(id))
            .set("Authorization", auth(admin, "admin"))
            .send(c.body(bad.reason));
          expect(res.status, `${c.name}: ${bad.label}`).toBe(400);
          expect(res.body.code, `${c.name}: ${bad.label}`).toBe(bad.code);
        }
        expect(await c.read(id)).toEqual(before);
        expect(await prisma.auditLog.count({ where: { targetId: id } })).toBe(
          0,
        );
      });

      it("refuses someone who may not decide, even with a reason", async () => {
        const id = await c.make();
        const before = await c.read(id);
        const res = await request(app)
          .patch(c.reject(id))
          .set("Authorization", auth(ordinary, "user"))
          .send(c.body(VALID));
        expect(res.status).toBe(403);
        expect(await c.read(id)).toEqual(before);
      });

      it("rejects with a valid reason, stored trimmed and audited", async () => {
        const id = await c.make();
        const res = await request(app)
          .patch(c.reject(id))
          .set("Authorization", auth(admin, "admin"))
          .send(c.body(VALID));
        expect(res.status).toBe(200);

        const row = await c.read(id);
        expect(row.status).toBe(c.rejectedStatus);
        expect(row.rejectionReason).toBe(VALID.trim());

        const audits = await prisma.auditLog.findMany({
          where: { targetId: id },
        });
        expect(audits).toHaveLength(1);
        expect(audits[0].metadata).toMatchObject({ reason: VALID.trim() });
      });

      it("accepts exactly 10 and exactly 1,000 characters", async () => {
        for (const reason of ["1234567890", "y".repeat(1000)]) {
          const id = await c.make();
          const res = await request(app)
            .patch(c.reject(id))
            .set("Authorization", auth(admin, "admin"))
            .send(c.body(reason));
          expect(res.status, `${c.name}: ${reason.length}`).toBe(200);
          expect((await c.read(id)).rejectionReason).toBe(reason);
        }
      });
    });
  }

  it("shows a listing's reason in its owner's lists only to the owner and admins", async () => {
    const assetId = await cases[1].make();
    const serviceId = await cases[2].make();
    const venueId = await cases[0].make();
    for (const path of [
      `/api/v1/admin/assets/${assetId}/reject`,
      `/api/v1/admin/services/${serviceId}/reject`,
      `/api/v1/admin/venues/${venueId}/reject`,
    ]) {
      const res = await request(app)
        .patch(path)
        .set("Authorization", auth(admin, "admin"))
        .send({ reason: VALID });
      expect(res.status, path).toBe(200);
    }

    const lists = [
      { path: `/api/v1/asset?ownerId=${owner.id}`, key: "assets", id: assetId },
      {
        path: `/api/v1/service?ownerId=${owner.id}`,
        key: "services",
        id: serviceId,
      },
      {
        path: `/api/v1/venues?mayorId=${owner.id}`,
        key: "venues",
        id: venueId,
      },
    ];
    for (const { path, key, id } of lists) {
      const find = (body: Record<string, { id: string }[]>) =>
        (body[key] ?? []).find((r) => r.id === id) as
          (Record<string, unknown> & { id: string }) | undefined;

      for (const viewer of [owner, admin]) {
        const res = await request(app)
          .get(path)
          .set(
            "Authorization",
            auth(viewer, viewer === admin ? "admin" : "user"),
          );
        expect(res.status, path).toBe(200);
        expect(find(res.body)?.rejectionReason, path).toBe(VALID.trim());
      }

      for (const res of [
        await request(app).get(path),
        await request(app)
          .get(path)
          .set("Authorization", auth(ordinary, "user")),
      ]) {
        expect(res.status, path).toBe(200);
        for (const row of res.body[key] ?? []) {
          expect(row, path).not.toHaveProperty("rejectionReason");
        }
      }
    }
  });

  it("drops an earlier rejection's reason once the listing is approved", async () => {
    for (const c of cases.slice(0, 3)) {
      const id = await c.make();
      const base = c.reject(id).replace(/\/reject$/, "");
      const rejected = await request(app)
        .patch(`${base}/reject`)
        .set("Authorization", auth(admin, "admin"))
        .send({ reason: VALID });
      expect(rejected.status, c.name).toBe(200);
      const approved = await request(app)
        .patch(`${base}/approve`)
        .set("Authorization", auth(admin, "admin"));
      expect(approved.status, c.name).toBe(200);
      expect((await c.read(id)).rejectionReason, c.name).toBeNull();
    }
  });

  it("leaves approvals as they were: no reason needed", async () => {
    const venueId = await cases[0].make();
    const assetId = await cases[1].make();
    const roleId = await cases[5].make();
    for (const [path, body] of [
      [`/api/v1/admin/venues/${venueId}/approve`, {}],
      [`/api/v1/admin/assets/${assetId}/approve`, {}],
      [`/api/v1/role-requests/review/${roleId}`, { status: "approved" }],
    ] as const) {
      const res = await request(app)
        .patch(path)
        .set("Authorization", auth(admin, "admin"))
        .send(body);
      expect(res.status, path).toBe(200);
    }
    expect((await cases[1].read(assetId)).rejectionReason).toBeNull();
  });

  it("never shows a listing's reason through a public package that holds it", async () => {
    const venueId = await cases[0].make();
    const assetId = await cases[1].make();
    const templateId = keep(
      "template",
      (
        await prisma.eventTemplate.create({
          data: {
            ownerId: owner.id,
            name: `D6 public package ${run}`,
            description: "d6 fixture",
            category: "corporate",
            status: "published",
            isPublic: true,
          },
        })
      ).id,
    );
    await prisma.eventTemplateVenue.create({ data: { templateId, venueId } });
    await prisma.eventTemplateAsset.create({ data: { templateId, assetId } });
    try {
      // An admin takes down listings that a live package still holds.
      for (const path of [
        `/api/v1/admin/venues/${venueId}/reject`,
        `/api/v1/admin/assets/${assetId}/reject`,
      ]) {
        const res = await request(app)
          .patch(path)
          .set("Authorization", auth(admin, "admin"))
          .send({ reason: VALID });
        expect(res.status, path).toBe(200);
      }

      const res = await request(app).get(
        `/api/v1/event-templates/browse/${templateId}`,
      );
      expect(res.status).toBe(200);
      const { templateVenues, templateAssets } = res.body.data;
      expect(templateVenues[0].venue.id).toBe(venueId);
      expect(templateVenues[0].venue).not.toHaveProperty("rejectionReason");
      expect(templateAssets[0].asset.id).toBe(assetId);
      expect(templateAssets[0].asset).not.toHaveProperty("rejectionReason");
      expect(JSON.stringify(res.body)).not.toContain(VALID.trim());
    } finally {
      await prisma.eventTemplateVenue.deleteMany({ where: { templateId } });
      await prisma.eventTemplateAsset.deleteMany({ where: { templateId } });
    }
  });
});
