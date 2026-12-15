import { describe, expect, it, vi } from "vitest";

// api#749: a user-side write that announces the admin queue changed must
// retire the cached queue before admins are told to refetch it.
const order: string[] = [];

vi.mock("../src/infrastructure/socket/socket.server", () => ({ io: {} }));
vi.mock("../src/infrastructure/socket/socket.utils", () => ({
  emitInvalidateToAdmins: vi.fn((_io, topic: string) =>
    order.push(`emit:${topic}`),
  ),
  emitInvalidateToUser: vi.fn(),
  emitToAll: vi.fn(),
}));
vi.mock("../src/modules/admin/admin-cache", () => ({
  invalidateAdminQueues: vi.fn(async () => {
    await Promise.resolve();
    order.push("invalidate");
  }),
}));

import { announceAdminQueueChanged } from "../src/infrastructure/socket/invalidate";

describe("announceAdminQueueChanged", () => {
  it("drops the admin queue cache, then tells admins to refetch", async () => {
    announceAdminQueueChanged();
    await vi.waitFor(() => expect(order).toHaveLength(2));
    expect(order).toEqual(["invalidate", "emit:admin:pending"]);
  });
});
