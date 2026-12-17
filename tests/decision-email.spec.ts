import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  event: { findUnique: vi.fn() },
}));
const email = vi.hoisted(() => ({ sendRejectedEmail: vi.fn(async () => {}) }));

vi.mock("../src/utils/prisma", () => ({ prisma: db }));
vi.mock("../src/utils/emails/rejected", () => email);
vi.mock("../src/utils/emails/approved", () => ({
  sendApprovedEmail: vi.fn(async () => {}),
}));

const { sendDecisionEmail } =
  await import("../src/modules/notifications/decision-email");

describe("event rejection email recipients", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("sends one email to each distinct host and client", async () => {
    db.event.findUnique.mockResolvedValue({
      name: "Launch night",
      client: { email: "client@example.test" },
      host: { email: "host@example.test" },
    });

    sendDecisionEmail({
      entity: "event",
      id: "event-1",
      approved: false,
      reason: "The requested date is unavailable.",
    });

    await vi.waitFor(() =>
      expect(email.sendRejectedEmail).toHaveBeenCalledTimes(2),
    );
    expect(email.sendRejectedEmail).toHaveBeenCalledWith({
      to: "client@example.test",
      entityName: "Launch night",
      entityType: "Event",
      reason: "The requested date is unavailable.",
    });
    expect(email.sendRejectedEmail).toHaveBeenCalledWith({
      to: "host@example.test",
      entityName: "Launch night",
      entityType: "Event",
      reason: "The requested date is unavailable.",
    });
  });

  it("deduplicates the same person or shared email and excludes unrelated users", async () => {
    db.event.findUnique.mockResolvedValue({
      name: "Launch night",
      client: { email: "same@example.test" },
      host: { email: "SAME@example.test " },
    });

    sendDecisionEmail({
      entity: "event",
      id: "event-1",
      approved: false,
      reason: "The requested date is unavailable.",
    });

    await vi.waitFor(() =>
      expect(email.sendRejectedEmail).toHaveBeenCalledTimes(1),
    );
    expect(email.sendRejectedEmail).toHaveBeenCalledWith({
      to: "same@example.test",
      entityName: "Launch night",
      entityType: "Event",
      reason: "The requested date is unavailable.",
    });
  });
});
