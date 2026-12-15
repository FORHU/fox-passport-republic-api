import { beforeEach, describe, expect, it, vi } from "vitest";
import { sendBookingConfirmationEmail } from "../src/utils/emails/confirmation";

const transport = vi.hoisted(() => ({ resend: vi.fn(), smtp: vi.fn() }));
vi.mock("../src/config", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/config")>()),
  RESEND_API_KEY: "test-only",
}));
vi.mock("resend", () => ({
  Resend: class {
    emails = { send: transport.resend };
  },
}));
vi.mock("nodemailer", () => ({
  createTransport: () => ({ sendMail: transport.smtp }),
  getTestMessageUrl: () => false,
}));

const confirmation = {
  bookingId: "booking-707",
  to: "guest@example.test",
  eventName: "Test booking",
  startDate: "2026-12-15T00:00:00Z",
  totalPaid: "PHP 1050",
};

describe("booking confirmation delivery", () => {
  beforeEach(() => {
    transport.resend.mockReset();
    transport.smtp.mockReset();
  });

  it("delivers one confirmation after an explicit provider refusal", async () => {
    transport.resend.mockResolvedValue({
      data: null,
      error: { name: "validation_error", message: "Sender refused" },
    });
    transport.smtp.mockResolvedValue({ response: "250 OK" });
    await expect(sendBookingConfirmationEmail(confirmation)).resolves.toBe(
      true,
    );
    expect(transport.resend).toHaveBeenCalled();
    expect(transport.smtp).toHaveBeenCalledOnce();
    expect(transport.smtp).toHaveBeenCalledWith(
      expect.objectContaining({ to: confirmation.to }),
    );
  });

  it("does not deliver a second confirmation if the provider accepted the first but its response was lost", async () => {
    const deliveries: string[] = [];
    const acceptedKeys = new Set<string>();
    transport.resend.mockImplementation(async (mail, options) => {
      const key = options?.idempotencyKey;
      if (!key || !acceptedKeys.has(key)) deliveries.push(mail.to);
      if (key) acceptedKeys.add(key);
      if (transport.resend.mock.calls.length === 1)
        throw new Error("Response timed out");
      return { data: { id: "test-message" }, error: null };
    });
    transport.smtp.mockImplementation(async (mail) => {
      deliveries.push(mail.to);
      return { response: "250 OK" };
    });

    await sendBookingConfirmationEmail(confirmation);
    expect(deliveries).toEqual([confirmation.to]);
  });
});
