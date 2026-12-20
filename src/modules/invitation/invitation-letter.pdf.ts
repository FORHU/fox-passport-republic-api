import PDFDocument from "pdfkit";
import QRCode from "qrcode";

/** What the guest's letter says (api#573). */
export interface LetterData {
  eventName: string;
  startAt: Date;
  placeName: string | null;
  city: string | null;
  /** Only once the guest accepted; never for a private Place before. */
  /** A Venue's. Never a private Place's: a file can't be taken back. */
  address: string | null;
  isPrivatePlace: boolean;
  hostName: string;
  guestName: string;
  /** What the QR carries: the guest's personal link, null without account. */
  qrUrl: string | null;
  /** Set once the guest was checked in under the passport's own rules. */
  stamp: { placeName: string; date: Date } | null;
}

const INK = "#D6246E";
const MONTHS = [
  "JAN",
  "FEB",
  "MAR",
  "APR",
  "MAY",
  "JUN",
  "JUL",
  "AUG",
  "SEP",
  "OCT",
  "NOV",
  "DEC",
];

/** "02 DEC 2026", the stamp's own date format. */
export function stampDate(d: Date) {
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${day} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

function when(d: Date) {
  return d.toLocaleString("en-PH", {
    dateStyle: "full",
    timeStyle: "short",
    timeZone: "Asia/Manila",
  });
}

/** The fox stamp, drawn in vector at (cx, cy), `w` wide, tilted like the app's. */
function drawStamp(
  doc: PDFKit.PDFDocument,
  cx: number,
  cy: number,
  w: number,
  stamp: { placeName: string; date: Date },
) {
  const k = w / 336;
  doc.save();
  doc.translate(cx, cy).rotate(-4).scale(k);
  doc.strokeColor(INK).fillColor(INK);
  doc.lineWidth(7).ellipse(0, 0, 168, 118).stroke();
  doc.lineWidth(2);
  doc.path("M-150.8 -21 A154 104 0 0 1 150.8 -21").stroke();
  doc.path("M-147 31 A154 104 0 0 0 147 31").stroke();
  doc.lineWidth(4).rect(-153, -21, 306, 52).stroke();
  const name = stamp.placeName.toUpperCase();
  const size = Math.max(11, Math.min(26, 560 / Math.max(name.length, 1)));
  doc.font("Helvetica-Bold").fontSize(size);
  doc.text(name, -150, -2 - size / 2, {
    width: 300,
    align: "center",
    lineBreak: false,
  });
  doc.font("Helvetica").fontSize(12);
  doc.text(stampDate(stamp.date).split("").join(" "), -150, 20, {
    width: 300,
    align: "center",
    lineBreak: false,
  });
  doc.restore();
}

/** One A4 page: the invitation, its ticket QR, and the stamp once attended. */
export async function renderLetter(data: LetterData): Promise<Buffer> {
  const doc = new PDFDocument({ size: "A4", margin: 56 });
  const chunks: Buffer[] = [];
  doc.on("data", (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });

  doc.fillColor(INK).font("Helvetica-Bold").fontSize(12);
  doc.text("FOX PASSPORT", { characterSpacing: 3 });
  doc.moveDown(2);
  doc.fillColor("#222").font("Helvetica").fontSize(13);
  doc.text(`Dear ${data.guestName},`);
  doc.moveDown(0.8);
  doc.text(`${data.hostName} invites you to`);
  doc.moveDown(0.6);
  doc.font("Helvetica-Bold").fontSize(26).text(data.eventName);
  doc.moveDown(1.2);

  const row = (label: string, value: string) => {
    doc.font("Helvetica-Bold").fontSize(10).fillColor("#888");
    doc.text(label.toUpperCase(), { characterSpacing: 1.5 });
    doc.font("Helvetica").fontSize(14).fillColor("#222").text(value);
    doc.moveDown(0.7);
  };
  row("When", when(data.startAt));
  const where = [data.placeName, data.city].filter(Boolean).join(", ");
  if (where) row("Place", where);
  if (data.address) row("Address", data.address);
  else if (data.isPrivatePlace) {
    row("Address", "Sign in to FoxPassport to see it");
  }
  row("Invited by", data.hostName);
  row("Guest", data.guestName);

  if (data.qrUrl) {
    const png = await QRCode.toBuffer(data.qrUrl, {
      margin: 1,
      width: 300,
    });
    doc.image(png, 56, 520, { width: 130 });
    doc.font("Helvetica").fontSize(10).fillColor("#666");
    doc.text("Show this code at the door.", 200, 560, { width: 250 });
  }
  if (data.stamp) {
    drawStamp(doc, 430, 590, 220, data.stamp);
  }
  doc.end();
  return done;
}
