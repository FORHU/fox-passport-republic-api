import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import type { RoleType, SystemRole } from "@prisma/client";
import app from "../src/app";
import { prisma } from "../src/utils/prisma";
import { createTestToken } from "./setup";

/**
 * Who can post on Republic, and with how much (api#882, after api#644 had
 * kept posting to Foxers): everyone posts and reposts. A citizen's post holds
 * up to 4 photos, or one video; Foxers, Partners and admins keep 10.
 */
describe("who can post on Republic, and with how much (HTTP)", () => {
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
  const photos = (n: number) =>
    Array.from({ length: n }, (_, i) => `https://cdn.test/${run}/p${i}.webp`);
  const video = (name = "clip") => `https://videos.test/${run}/${name}.MP4?v=1`;
  const publish = (u: Person, mediaUrls: string[] = []) =>
    send("post", u, "", {
      type: "citizen_experience",
      content: "Hello",
      mediaUrls,
    });
  const LIMIT = "A post can have up to 4 photos, or one video.";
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

  it("lets a citizen post and repost again", async () => {
    expect((await publish(citizen)).status).toBe(201);
    const repost = await send("post", citizen, `/${foxerPostId}/repost`);
    expect(repost.status).toBe(201);
  });

  it("takes up to 4 photos, or one video, in a citizen's post", async () => {
    expect((await publish(citizen, photos(4))).status).toBe(201);
    expect((await publish(citizen, [video()])).status).toBe(201);

    const before = await prisma.post.count({ where: { authorId: citizen.id } });
    for (const media of [
      photos(5),
      [video(), ...photos(1)],
      [video("a"), video("b")],
    ]) {
      const res = await publish(citizen, media);
      expect(res.status).toBe(400);
      expect(res.body.message).toBe(LIMIT);
    }
    expect(await prisma.post.count({ where: { authorId: citizen.id } })).toBe(
      before,
    );
  });

  it("holds an edit to the same limit", async () => {
    const { id } = (await publish(citizen, photos(1))).body.data;

    const over = await send("patch", citizen, `/${id}`, {
      mediaUrls: photos(5),
    });
    expect(over.status).toBe(400);
    expect(over.body.message).toBe(LIMIT);

    const within = await send("patch", citizen, `/${id}`, {
      mediaUrls: photos(4),
    });
    expect(within.status).toBe(200);
  });

  it("gives a role that isn't a Foxer role a citizen's limit", async () => {
    expect((await publish(coordinator, photos(4))).status).toBe(201);
    expect((await publish(coordinator, photos(5))).status).toBe(400);
  });

  it.each(["venueFoxer", "providerFoxer", "eventFoxer", "investor"] as const)(
    "lets a %s post 9 photos and a video, and repost",
    async (role) => {
      // The database requires a Partner to be a Provider too.
      const foxer = await makeUser(
        role,
        role === "investor" ? [role, "providerFoxer"] : [role],
      );
      expect((await publish(foxer, [...photos(9), video()])).status).toBe(201);
      const repost = await send("post", foxer, `/${oldPostId}/repost`);
      expect(repost.status).toBe(201);
    },
  );

  it("lets an admin post 10 photos", async () => {
    expect((await publish(admin, photos(10))).status).toBe(201);
  });

  it("leaves a citizen's earlier post visible, editable and removable", async () => {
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
