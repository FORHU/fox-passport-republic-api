import { describe, it, expect } from "vitest";

/**
 * api#676 (audit SEC-02): `POST /event-transactions` created gear, service and
 * venue lines on any event for any signed-in caller, with no owner check, and
 * reserved the Suppliers' dates. No app called it; the server's match and
 * quotation flows create lines through the service. It is gone, and every
 * remaining route signs the caller in, so each one's service can check who it
 * is (Event Foxer, provider or booking owner).
 */

import router from "../src/modules/event-transaction/event-transaction.routes";
import { authenticate } from "../src/middleware/auth.middleware";

type Layer = {
  route?: {
    path: string;
    methods: Record<string, boolean>;
    stack: { handle: unknown }[];
  };
};
const routes = (router as unknown as { stack: Layer[] }).stack
  .map((l) => l.route)
  .filter((r): r is NonNullable<Layer["route"]> => !!r);

describe("event-transaction routes (api#676)", () => {
  it("has no POST / to create lines on an event", () => {
    expect(routes.some((r) => r.path === "/" && r.methods.post)).toBe(false);
  });

  it("still serves the scoped routes", () => {
    const has = (method: string, path: string) =>
      routes.some((r) => r.path === path && r.methods[method]);
    expect(has("patch", "/:id/review")).toBe(true);
    expect(has("post", "/:id/replace")).toBe(true);
    expect(has("post", "/event/:eventId/reschedule")).toBe(true);
  });

  it("signs the caller in on every route", () => {
    for (const r of routes) {
      expect(r.stack[0]?.handle, `${Object.keys(r.methods)} ${r.path}`).toBe(
        authenticate,
      );
    }
  });
});
