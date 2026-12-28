import { AgreementKind, RoleType } from "@prisma/client";
import { describe, expect, it } from "vitest";
import {
  renderAgreementPdf,
  type AgreementPdfInput,
} from "../src/modules/agreement/agreement.pdf";

describe("Foxer agreement PDF", () => {
  it("generates a PDF with a readable role label for each Foxer role", async () => {
    const document = {
      format: 1,
      agreementId: "agreement-role-test",
      userId: "user-role-test",
      partyName: "Foxer",
      role: RoleType.eventFoxer,
      kind: AgreementKind.original,
      previousAgreementId: null,
      templateVersionId: "version-role-test",
      templateVersion: 1,
      title: "Agreement",
      clauses: [],
      termsDefinition: [],
      terms: {},
      effectiveAt: "2026-12-28T00:00:00.000Z",
      expiresAt: null,
    } satisfies AgreementPdfInput["document"];
    const roles = [
      [RoleType.eventFoxer, "Event Foxer"],
      [RoleType.venueFoxer, "Venue Foxer"],
      [RoleType.providerFoxer, "Provider Foxer"],
      [RoleType.investor, "Investor"],
    ] as const;

    for (const [role, label] of roles) {
      const pdf = await renderAgreementPdf({
        id: document.agreementId,
        status: "active",
        contentHash: "a".repeat(64),
        document: { ...document, role },
        signatures: [],
      });
      const source = pdf.toString("latin1");
      expect(source.startsWith("%PDF-")).toBe(true);
      const cmap = source.slice(
        source.indexOf("begincmap"),
        source.indexOf("endcmap"),
      );
      for (const character of label) {
        expect(cmap).toContain(
          character.codePointAt(0)!.toString(16).padStart(4, "0"),
        );
      }
    }
  });

  it("renders canonical terms, readable labels, the embedded font, hash, and signatures", async () => {
    const hash = "a".repeat(64);
    const pdf = await renderAgreementPdf({
      id: "agreement-1",
      status: "active",
      contentHash: hash,
      document: {
        format: 1,
        agreementId: "agreement-1",
        userId: "user-1",
        partyName: "Ana Reyes",
        role: RoleType.providerFoxer,
        kind: AgreementKind.original,
        previousAgreementId: "agreement-old",
        templateVersionId: "version-2",
        templateVersion: 2,
        title: "Provider Agreement",
        clauses: [
          {
            key: "rates",
            heading: "Rates",
            body: "The rate is agreed.",
          },
        ],
        termsDefinition: [
          { key: "rate", label: "Rate", type: "money", required: true },
          {
            key: "commission",
            label: "Commission",
            type: "percentage",
            required: true,
          },
        ],
        terms: { rate: "1250.00", commission: "12.50" },
        effectiveAt: "2026-12-28T00:00:00.000Z",
        expiresAt: null,
      },
      signatures: [
        {
          signerName: "Ana Reyes",
          capacity: "foxer",
          contentHash: hash,
          signedAt: "2026-12-28T00:00:00.000Z",
        },
        {
          signerName: "Averie Gaspar",
          capacity: "company_representative",
          contentHash: hash,
          signedAt: "2026-12-28T00:01:00.000Z",
        },
      ],
    });
    const source = pdf.toString("latin1");
    expect(source.startsWith("%PDF-")).toBe(true);
    expect(source).toContain("/FontFile2");
    expect(source.match(/\/FontFile2/g)).toHaveLength(1);
    expect(source).toContain("NotoSans");
    expect(source).toContain("/ToUnicode");
    const cmap = source.slice(
      source.indexOf("begincmap"),
      source.indexOf("endcmap"),
    );
    for (const character of "Provider FoxerTemplate version: 212.50%agreement-oldversion-2Ana ReyesAverie Gaspar") {
      expect(cmap).toContain(
        character.codePointAt(0)!.toString(16).padStart(4, "0"),
      );
    }
    expect(cmap).toContain("20b1");
    expect(cmap).toContain("0061");
    expect(source.endsWith("%%EOF\n")).toBe(true);
  });
});
