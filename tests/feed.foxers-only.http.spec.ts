import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import type { RoleType, SystemRole } from "@prisma/client";
import app from "../src/app";
import { prisma } from "../src/utils/prisma";
import { createTestToken } from "./setup";

/** api#644: only Foxers (and admins) write posts and reposts on Republic. */
describe("who can post on Republic (HTTP)", () => {
  const run = Math.random().toString(36).slice(2, 8);
  type Person = {
    id: string;
    email: string;
    systemRole: SystemRole;
    roleType: RoleType[];
  };
  const people: Person[] = [];
  let citizen: Person, coordinator: Person, admin: Person, venue: Person;
  let oldPostId: string, foxerPostId: string;

  const makeUser = async (
    name: string,
    roleType: RoleType[] = [],
    systemRole: SystemRole = "user",
  ) => {
    const user = await prisma.user.create({
      data: {
        email: `post_${name}_${run}@test.com`,
        password: "pw",
        name,
        roleType,
        systemRole,
        isEmailVerified: true,
      },
      select: { id: true, email: true, systemRole: true, roleType: true },
    });
    people.push(user);
    return user;
  };
  const auth = (u: Person) =>
    `Bearer ${createTestToken(u.id, u.email, u.roleType, u.systemRole)}`;
  const send = (
    method: "post" | "patch" | "delete",
    u: Person,
    path: string,
    body: object = {},
  ) =>
    request(app)
      [method](`/api/v1/feed${path}`)
      .set("Authorization", auth(u))
      .send(body);
  const publish = (u: Person) =>
    send("post", u, "", { type: "citizen_experience", content: "Hello" });
  const oldPost = async (authorId: string) =>
    (
      await prisma.post.create({
        data: {
          authorId,
          type: "citizen_experience",
          tab: "community",
          content: "Before the rule",
        },
      })
    ).id;

  beforeAll(async () => {
    citizen = await makeUser("citizen");
    coordinator = await makeUser("coordinator", ["organizer"]);
    admin = await makeUser("admin", [], "admin");
    venue = await makeUser("venue", ["venueFoxer"]);
    oldPostId = await oldPost(citizen.id);
    foxerPostId = await oldPost(venue.id);
  });

  afterAll(async () => {
    const ids = people.map((p) => p.id);
    await prisma.notification.deleteMany({ where: { userId: { in: ids } } });
    await prisma.post.deleteMany({ where: { authorId: { in: ids } } });
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
  });

  it("refuses a post and a repost from a citizen, with a clear message", async () => {
    for (const res of [
      await publish(citizen),
      await send("post", citizen, `/${foxerPostId}/repost`),
    ]) {
      expect(res.status).toBe(403);
      expect(res.body.message).toBe("Only Foxers can post on Republic.");
    }
    expect(await prisma.post.count({ where: { authorId: citizen.id } })).toBe(
      1,
    );
  });

  it("refuses a role that isn't one of the four Foxer roles", async () => {
    expect((await publish(coordinator)).status).toBe(403);
  });

  it.each(["venueFoxer", "providerFoxer", "eventFoxer", "investor"] as const)(
    "lets a %s post and repost",
    async (role) => {
      // The database requires a Partner to be a Provider too.
      const foxer = await makeUser(
        role,
        role === "investor" ? [role, "providerFoxer"] : [role],
      );
      expect((await publish(foxer)).status).toBe(201);
      const repost = await send("post", foxer, `/${oldPostId}/repost`);
      expect(repost.status).toBe(201);
    },
  );

  it("lets an admin post", async () => {
    expect((await publish(admin)).status).toBe(201);
  });

  it("leaves a citizen's old post visible, editable and removable", async () => {
    const read = await request(app).get(`/api/v1/feed/${oldPostId}`);
    expect(read.status).toBe(200);
    const edited = await send("patch", citizen, `/${oldPostId}`, {
      content: "Edited",
    });
    expect(edited.status).toBe(200);
    expect((await send("delete", citizen, `/${oldPostId}`)).status).toBe(200);
  });

  it("still lets a citizen comment on a Foxer's post", async () => {
    const res = await send("post", citizen, `/${foxerPostId}/comments`, {
      content: "Nice",
    });
    expect(res.status).toBe(201);
  });
});
