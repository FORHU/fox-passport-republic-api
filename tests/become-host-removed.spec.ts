import { describe, it, expect } from "vitest";
import express from "express";
import request from "supertest";

/**
 * api#608 (S1): `POST /v1/users/become-host` let any signed-in account give
 * itself `eventFoxer` with no application. It is gone; Event Foxer comes only
 * from an approved Event Foxer application.
 */

import usersRouter from "../src/modules/users/users.routes";
import UsersSvc from "../src/modules/users/users.service";
import UsersRepo from "../src/modules/users/users.repository";

type Layer = {
  route?: { path: string; methods: Record<string, boolean> };
};

describe("become-host", () => {
  it("is no longer a route on /v1/users", () => {
    const paths = (usersRouter.stack as Layer[])
      .filter((l) => l.route)
      .map((l) => l.route!.path);
    expect(paths).not.toContain("/become-host");
  });

  it("answers 404 when called", async () => {
    const app = express();
    app.use(express.json());
    app.use("/v1/users", usersRouter);
    const res = await request(app).post("/v1/users/become-host").send({});
    // No route matches POST /become-host: express answers 404 before any
    // authentication, since nothing is mounted for it.
    expect(res.status).toBe(404);
  });

  it("leaves no self-service role grant behind in the users module", () => {
    expect((UsersSvc as unknown as Record<string, unknown>).becomeHost).toBe(
      undefined,
    );
    expect((UsersRepo as unknown as Record<string, unknown>).addRoleType).toBe(
      undefined,
    );
  });
});
