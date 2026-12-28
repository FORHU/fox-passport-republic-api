import PDFDocument from "pdfkit";
import path from "node:path";
import { canonicalJson } from "./agreement.content";
import type { agreementDocument } from "./agreement.content";

const fontPath = path.resolve(
  __dirname,
  "../../../assets/fonts/NotoSansLatinPeso.ttf",
);

export interface AgreementPdfInput {
  id: string;
  status: string;
  contentHash: string;
  document: ReturnType<typeof agreementDocument>;
  signatures: {
    signerName: string;
    capacity: string;
    contentHash: string;
    signedAt: string | Date;
  }[];
}

/** Layout and font choices stay outside agreementDocument and its signed hash. */
export async function renderAgreementPdf(
  agreement: AgreementPdfInput,
): Promise<Buffer> {
  const doc = new PDFDocument({ size: "A4", margin: 52, compress: false });
  doc.registerFont("NotoSans", fontPath);
  const chunks: Buffer[] = [];
  doc.on("data", (chunk: Buffer) => chunks.push(chunk));
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });

  doc.info.Title = agreement.document.title;
  doc.info.Subject = `FoxPassport agreement ${agreement.id}`;
  doc
    .font("NotoSans")
    .fontSize(18)
    .fillColor("#222")
    .text(agreement.document.title, { width: 490 });
  doc.moveDown(0.7).fontSize(10).fillColor("#555");
  doc.text(`Agreement ID: ${agreement.id}`);
  doc.text(`Status: ${agreement.status}`);
  doc.text(
    `Role: ${roleLabel(agreement.document.role)} · ${agreement.document.kind}`,
  );
  doc.text(`Template version: ${agreement.document.templateVersion}`);
  doc.text(`Foxer: ${agreement.document.partyName ?? "Account unavailable"}`);
  doc.text(`Effective: ${date(agreement.document.effectiveAt)}`);
  doc.text(
    `Expires: ${agreement.document.expiresAt ? date(agreement.document.expiresAt) : "No end date"}`,
  );
  doc.moveDown();

  doc.fontSize(13).fillColor("#222").text("Agreement terms").moveDown(0.4);
  for (const term of agreement.document.termsDefinition) {
    const value = agreement.document.terms[term.key];
    const rendered =
      value === undefined
        ? "Not set"
        : term.type === "percentage"
          ? `${value}%`
          : term.type === "money"
            ? `\u20B1${value}`
            : String(value);
    doc
      .fontSize(10)
      .fillColor("#444")
      .text(`${term.label}: `, { continued: true });
    doc.fillColor("#222").text(rendered, { width: 490 });
    doc.moveDown(0.25);
  }
  doc.moveDown(0.5);
  for (const [index, clause] of agreement.document.clauses.entries()) {
    doc
      .fontSize(11)
      .fillColor("#222")
      .text(`${index + 1}. ${clause.heading}`, { width: 490 });
    doc
      .moveDown(0.2)
      .fontSize(9)
      .fillColor("#333")
      .text(clause.body, { width: 490, align: "left" });
    doc.moveDown(0.7);
  }

  doc
    .addPage()
    .fontSize(13)
    .fillColor("#222")
    .text("Canonical agreement data")
    .moveDown(0.4)
    .fontSize(7)
    .fillColor("#333")
    .text(
      JSON.stringify(JSON.parse(canonicalJson(agreement.document)), null, 2),
      {
        width: 490,
        lineGap: 2,
      },
    );

  doc
    .addPage()
    .fontSize(14)
    .fillColor("#222")
    .text("Signing record")
    .moveDown(0.5);
  doc
    .fontSize(9)
    .fillColor("#333")
    .text("SHA-256 content hash (the document both parties sign):");
  doc
    .fontSize(8)
    .text(agreement.contentHash, { width: 490, lineBreak: true })
    .moveDown();
  if (agreement.signatures.length === 0)
    doc.fontSize(10).text("No signatures recorded.");
  for (const signature of agreement.signatures) {
    doc.fontSize(10).fillColor("#222").text(signature.signerName);
    doc
      .fontSize(9)
      .fillColor("#444")
      .text(
        `${signature.capacity === "foxer" ? "Foxer" : "Company representative"} · ${date(signature.signedAt)}`,
      );
    doc.fontSize(8).text(signature.contentHash, { width: 490 }).moveDown(0.6);
  }
  doc.end();
  return done;
}

function roleLabel(role: string) {
  return (
    (
      {
        eventFoxer: "Event Foxer",
        venueFoxer: "Venue Foxer",
        providerFoxer: "Provider Foxer",
        investor: "Investor",
      } as Record<string, string>
    )[role] ?? role
  );
}

function date(value: string | Date) {
  const parsed = value instanceof Date ? value : new Date(value);
  return parsed.toLocaleString("en-PH", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "Asia/Manila",
  });
}
