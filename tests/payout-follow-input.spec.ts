import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import request from "supertest";
import app from "../src/app";
import { signTestSession } from "./helpers/test-session";

const auth = () =>
  `Bearer ${signTestSession({ userId: randomUUID(), systemRole: "user" })}`;

it.each(["page=-1", "page=0", "page=1.5", "limit=-1", "limit=101"])(
  "rejects invalid payout pagination (%s)",
  async (query) => {
    await request(app)
      .get(`/api/v1/payouts/me?${query}`)
      .set("Authorization", auth())
      .expect(400);
  },
);

it.each(["counts", "followers", "following"])(
  "returns 404 for an unknown user's %s",
  async (route) => {
    const response = await request(app)
      .get(`/api/v1/follows/${randomUUID()}/${route}`)
      .set("Authorization", auth())
      .expect(404);
    expect(response.body.message).toBe("User not found");
  },
);
