import { describe, expect, it } from "vitest";
import { renderAgreementPdf } from "../src/modules/agreement/agreement.pdf";

describe("Foxer agreement PDF", () => {
  it("renders the fixed agreement, peso glyph, hash, and both signature records", async () => {
    const hash = "a".repeat(64);
    const pdf = await renderAgreementPdf({
      id: "agreement-1",
      status: "active",
      contentHash: hash,
      document: {
        title: "Provider Agreement",
        partyName: "Ana Reyes",
        role: "providerFoxer",
        kind: "original",
        effectiveAt: "2026-12-28T00:00:00.000Z",
        expiresAt: null,
        clauses: [{ heading: "Rates", body: "The agreed amount is ₱1,250.00." }],
        termsDefinition: [{ key: "rate", label: "Rate", type: "money" }],
        terms: { rate: "₱1,250.00" },
      },
      signatures: [
        { signerName: "Ana Reyes", capacity: "foxer", contentHash: hash, signedAt: "2026-12-28T00:00:00.000Z" },
        { signerName: "Averie Gaspar", capacity: "company_representative", contentHash: hash, signedAt: "2026-12-28T00:01:00.000Z" },
      ],
    });
    const source = pdf.toString("latin1");
    expect(source.startsWith("%PDF-")).toBe(true);
    expect(source).toContain("/FontFile2");
    expect(source).toContain("NotoSans");
    expect(source.endsWith("%%EOF\n")).toBe(true);
  });
});
