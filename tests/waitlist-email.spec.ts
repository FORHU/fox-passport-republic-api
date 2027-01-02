import { describe, expect, it, vi } from "vitest";

const email = vi.hoisted(() => ({ send: vi.fn().mockResolvedValue(true) }));

vi.mock("../src/utils/emails/base", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  sendResendEmail: email.send,
}));

import { sendWaitlistSpotAvailableEmail } from "../src/utils/emails/waitlist";

describe("waitlist spot email", () => {
  it("links to the event package page served by Web", async () => {
    await sendWaitlistSpotAvailableEmail({
      to: "guest@example.com",
      eventName: "Jazz Night",
      templateId: "package-42",
    });

    const payload = email.send.mock.calls[0][0] as { html: string };
    expect(payload.html).toContain("/event/package-42");
    expect(payload.html).not.toContain("/events/package-42");
  });
});
