import PDFDocument from "pdfkit";

const PESO = "₱";
const pesoFont = require.resolve(
  "@fontsource/noto-sans/files/noto-sans-latin-ext-400-normal.woff2",
);

export interface AgreementPdfInput {
  id: string;
  status: string;
  contentHash: string;
  document: {
    title: string;
    partyName: string | null;
    role: string;
    kind: string;
    effectiveAt: string;
    expiresAt: string | null;
    clauses: { heading: string; body: string }[];
    termsDefinition: { key: string; label: string; type: string }[];
    terms: Record<string, string | number>;
  };
  signatures: {
    signerName: string;
    capacity: string;
    contentHash: string;
    signedAt: string | Date;
  }[];
}

/**
 * Renders the already-hashed agreement document. Layout and font choices stay
 * outside `agreementDocument` and cannot change the content hash.
 */
export async function renderAgreementPdf(
  agreement: AgreementPdfInput,
): Promise<Buffer> {
  const doc = new PDFDocument({ size: "A4", margin: 52, bufferPages: true });
  doc.registerFont("NotoPeso", pesoFont);
  const chunks: Buffer[] = [];
  doc.on("data", (chunk: Buffer) => chunks.push(chunk));
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });

  doc.info.Title = agreement.document.title;
  doc.info.Subject = `FoxPassport agreement ${agreement.id}`;
  doc.font("Helvetica-Bold").fontSize(18).fillColor("#222");
  richText(doc, agreement.document.title, { width: 490 }, "Helvetica-Bold");
  doc.moveDown(0.7);
  doc.font("Helvetica").fontSize(10).fillColor("#555");
  doc.text(`Agreement ID: ${agreement.id}`);
  doc.text(`Status: ${agreement.status}`);
  doc.text(`Role: ${agreement.document.role} · ${agreement.document.kind}`);
  doc.text(`Foxer: ${agreement.document.partyName ?? "Account unavailable"}`);
  doc.text(`Effective: ${date(agreement.document.effectiveAt)}`);
  doc.text(
    `Expires: ${agreement.document.expiresAt ? date(agreement.document.expiresAt) : "No end date"}`,
  );
  doc.moveDown();

  doc.font("Helvetica-Bold").fontSize(13).fillColor("#222");
  doc.text("Agreement terms");
  doc.moveDown(0.4);
  for (const term of agreement.document.termsDefinition) {
    doc.font("Helvetica-Bold").fontSize(10).fillColor("#444");
    richText(doc, `${term.label}: `, { continued: true }, "Helvetica-Bold");
    doc.font("Helvetica").fontSize(10).fillColor("#222");
    const value = agreement.document.terms[term.key];
    richText(doc, value === undefined ? "Not set" : String(value), {
      width: 490,
    }, "Helvetica");
    doc.moveDown(0.25);
  }
  doc.moveDown(0.5);

  for (const [index, clause] of agreement.document.clauses.entries()) {
    doc.font("Helvetica-Bold").fontSize(11).fillColor("#222");
    richText(doc, `${index + 1}. ${clause.heading}`, { width: 490 }, "Helvetica-Bold");
    doc.moveDown(0.2);
    doc.font("Helvetica").fontSize(9).fillColor("#333");
    richText(doc, clause.body, { width: 490, align: "left" }, "Helvetica");
    doc.moveDown(0.7);
  }

  doc.addPage();
  doc.font("Helvetica-Bold").fontSize(14).fillColor("#222");
  doc.text("Signing record");
  doc.moveDown(0.5);
  doc.font("Helvetica").fontSize(9).fillColor("#333");
  doc.text("SHA-256 content hash (the document both parties sign):");
  doc.font("Courier").fontSize(8).text(agreement.contentHash, {
    width: 490,
    lineBreak: true,
  });
  doc.moveDown();
  if (agreement.signatures.length === 0) {
    doc.font("Helvetica").fontSize(10).text("No signatures recorded.");
  }
  for (const signature of agreement.signatures) {
    doc.font("Helvetica-Bold").fontSize(10).fillColor("#222");
    doc.text(signature.signerName);
    doc.font("Helvetica").fontSize(9).fillColor("#444");
    doc.text(
      `${signature.capacity === "foxer" ? "Foxer" : "Company representative"} · ${date(signature.signedAt)}`,
    );
    doc.font("Courier").fontSize(8).text(signature.contentHash, {
      width: 490,
    });
    doc.moveDown(0.6);
  }
  doc.end();
  return done;
}

function date(value: string | Date) {
  const parsed = value instanceof Date ? value : new Date(value);
  return parsed.toLocaleString("en-PH", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "Asia/Manila",
  });
}

/** Uses the embedded font only for ₱; all other text stays in PDFKit fonts. */
function richText(
  doc: PDFKit.PDFDocument,
  value: string,
  options: PDFKit.Mixins.TextOptions = {},
  fontName = "Helvetica",
) {
  const parts = value.split(PESO);
  for (let index = 0; index < parts.length; index += 1) {
    const hasPesoAfter = index < parts.length - 1;
    if (parts[index] || !hasPesoAfter) {
      doc.font(fontName).text(parts[index], {
        ...options,
        continued: hasPesoAfter || options.continued,
      });
    }
    if (hasPesoAfter) {
      doc.font("NotoPeso").text(PESO, { ...options, continued: true });
    }
  }
  doc.font(fontName);
}
