import { escapeHtml, formatDate, EmailPayload } from "./base";
import { LOGO_CID, logoAttachment } from "./inline-logo";
import { categoryIcon, categoryIconCid } from "./category-icons";

/**
 * Guest invitation emails (api#570), rendered for the outbox. The invitation
 * itself never carries an address, other guests or a price: its params have
 * no field for them.
 *
 * Design A, "Ticket" (picked 2026-12-04): a white card with a small logo
 * line, one dark ticket holding the event, one lime button, the pass in its
 * own grey box. Built with tables and inline styles only, with its own
 * wrapper: several inboxes (YOPmail, some Outlook and Gmail views) drop a
 * <style> block, which is what the shared `wrapEmail` relies on. Each email
 * also carries a plain-text version.
 *
 * Gestalt: the ticket is the one dark object on white (figure/ground); the
 * event facts share one region and the address note sits beside "Where"
 * (common region, proximity); one lime action (focal point); a top-down
 * reading line from who invited to the pass (continuity).
 */

const INK = "#111114";
const MUTED = "#55555c";
const FAINT = "#6e6e76";
const LIME = "#C4E85A";
const CARD = "#111114";
const CARD_LINE = "#34343a";
const CARD_LABEL = "#9a9aa2";
const PAGE = "#f2f2f4";
const SANS =
  "'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Arial, sans-serif";
const MONO = "'Space Mono', 'SFMono-Regular', Menlo, Consolas, monospace";
/**
 * Headings: Archivo where the inbox loads web fonts (Apple Mail, iPhone,
 * some Android apps; Gmail never does), else the body font.
 */
const DISPLAY = `'Archivo', ${SANS}`;
const FONT_LINK =
  "https://fonts.googleapis.com/css2?family=Archivo:wght@800;900&family=Plus+Jakarta+Sans:wght@400;600;700;800&family=Space+Mono:wght@400;700&display=swap";

/** FoxPassport is a Philippine product: times read in Manila time. */
const TZ = "Asia/Manila";
const dayOf = (iso: string) =>
  new Date(iso).toLocaleDateString("en-US", {
    timeZone: TZ,
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
  });
const timeOf = (iso: string) =>
  new Date(iso).toLocaleTimeString("en-US", {
    timeZone: TZ,
    hour: "numeric",
    minute: "2-digit",
  });

const esc = escapeHtml;

/**
 * The page around every invitation email: a grey page, one white card with
 * a small logo line, and a quiet footer. No dark header bar, so the ticket
 * is the only dark object.
 */
function wrapInvite(inner: string, preheader: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="color-scheme" content="light">
<link href="${esc(FONT_LINK)}" rel="stylesheet">
<title>FoxPassport</title>
</head>
<body style="margin:0;padding:0;background:${PAGE};">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">${esc(preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${PAGE};">
  <tr>
    <td align="center" style="padding:32px 12px;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;background:#ffffff;border:1px solid #e5e5ea;border-radius:20px;border-collapse:separate;">
        <tr>
          <td style="padding:24px 32px 0;">
            <table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
              <td style="vertical-align:middle;"><img src="cid:${LOGO_CID}" width="22" height="22" alt="" style="display:block;width:22px;height:22px;max-width:22px;border:0;border-radius:50%;"></td>
              <td style="vertical-align:middle;padding-left:8px;font-family:${SANS};font-size:15px;font-weight:800;color:${INK};letter-spacing:-0.2px;">FoxPassport</td>
            </tr></table>
          </td>
        </tr>
        <tr>
          <td style="padding:24px 32px 32px;">${inner}</td>
        </tr>
        <tr>
          <td style="border-top:1px solid #eeeeef;padding:18px 32px;text-align:center;font-family:${SANS};font-size:12px;line-height:1.6;color:${FAINT};">© ${new Date().getFullYear()} FoxPassport · This is an automated message, please do not reply.</td>
        </tr>
      </table>
    </td>
  </tr>
</table>
</body>
</html>`;
}

/**
 * "Rina invited you" with Rina's face beside it (design A2): her profile
 * photo, else her initial in a periwinkle circle (Gestalt: proximity).
 */
const hostHeading = (
  title: string,
  subtitle: string,
  hostName: string,
  photoUrl?: string | null,
) => {
  const avatar = photoUrl
    ? `<img src="${esc(photoUrl)}" width="52" height="52" alt="" style="display:block;width:52px;height:52px;border-radius:50%;object-fit:cover;border:0;">`
    : `<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td width="52" height="52" align="center" style="width:52px;height:52px;border-radius:50%;background:#9AA8FF;font-family:${SANS};font-size:22px;font-weight:800;color:${INK};">${esc((hostName.trim()[0] ?? "?").toUpperCase())}</td></tr></table>`;
  return `
  <table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
    <td style="vertical-align:middle;padding-right:14px;">${avatar}</td>
    <td style="vertical-align:middle;">
      <h1 style="margin:0;font-family:${DISPLAY};font-size:28px;line-height:1.15;font-weight:800;color:${INK};letter-spacing:-0.5px;">${esc(title)}</h1>
      <div style="margin-top:2px;font-family:${SANS};font-size:14px;line-height:1.5;color:${MUTED};">${esc(subtitle)}</div>
    </td>
  </tr></table>`;
};

const heading = (text: string) =>
  `<h1 style="margin:0 0 6px;font-family:${DISPLAY};font-size:28px;line-height:1.2;font-weight:800;color:${INK};letter-spacing:-0.5px;">${esc(text)}</h1>`;

const para = (html: string, margin = "0 0 20px") =>
  `<p style="margin:${margin};font-family:${SANS};font-size:15px;line-height:1.6;color:${MUTED};">${html}</p>`;

const b = (s: string) => `<strong style="color:${INK};">${esc(s)}</strong>`;

/**
 * The masked sign-up email in bold, without Gmail and Apple Mail turning it
 * into a link: an invisible zero-width space before "@" and each "." stops
 * their address detection, and it reads the same.
 */
const bEmail = (s: string) =>
  `<strong style="color:${INK};">${esc(s).replace(/([@.])/g, "&#8203;$1")}</strong>`;

type Row = { label: string; value: string; note?: string };

/** One row of the ticket: a small grey label, its value, an optional note. */
const ticketRow = ({ label, value, note }: Row) => `
        <tr>
          <td style="padding:6px 0;width:76px;vertical-align:top;font-family:${MONO};font-size:11px;letter-spacing:1px;text-transform:uppercase;color:${CARD_LABEL};">${esc(label)}</td>
          <td style="padding:6px 0;vertical-align:top;font-family:${SANS};font-size:15px;line-height:1.4;font-weight:600;color:#ffffff;">${esc(value)}${
            note
              ? `<div style="margin-top:3px;font-size:12px;font-weight:400;color:${CARD_LABEL};">${esc(note)}</div>`
              : ""
          }</td>
        </tr>`;

/** The dark ticket: a stamp line, the event name, a tear line, the facts. */
/**
 * The no-photo header band for each event category (design A2): the same
 * ticket every time, the colour says the kind of event (Gestalt: similarity).
 * Bands differ in lightness too, for dark mode and colour-blind readers.
 */
const CATEGORY_BAND: Record<string, { color: string; label: string }> = {
  corporate: { color: "#9AA8FF", label: "Corporate" },
  birthday: { color: "#FFB547", label: "Birthday" },
  wedding: { color: "#F3C6CF", label: "Wedding" },
  social: { color: "#C4E85A", label: "Social" },
  other: { color: "#D9DCE4", label: "Event" },
};

/** The top of the ticket: the event's photo, else its category's band. */
const ticketTop = (
  eventName: string,
  photoUrl?: string | null,
  category?: string | null,
) => {
  if (photoUrl) {
    // 140 px keeps "I'm going" near the top of a small phone's screen; the
    // event's name is the alt text for screen readers and blocked images.
    return `
    <tr>
      <td style="padding:0;line-height:0;font-size:0;">
        <img src="${esc(photoUrl)}" width="496" alt="${esc(eventName)}" style="display:block;width:100%;max-width:100%;height:140px;object-fit:cover;border:0;border-radius:16px 16px 0 0;">
      </td>
    </tr>`;
  }
  const band = CATEGORY_BAND[category ?? ""] ?? CATEGORY_BAND.other;
  const icon = categoryIcon(category);
  // The band: the category's word top left, its line icon in a ring in the
  // middle. The icon travels inside the email (`bandImages` attaches it).
  return `
    <tr>
      <td style="padding:14px 18px 18px;background:${band.color};border-radius:16px 16px 0 0;">
        <div style="font-family:${MONO};font-size:11px;letter-spacing:2px;text-transform:uppercase;color:${INK};">${esc(band.label)}</div>
        <table role="presentation" align="center" cellpadding="0" cellspacing="0" border="0" style="margin:6px auto 0;"><tr>
          <td width="60" height="60" align="center" style="width:60px;height:60px;border:2px solid ${INK};border-radius:50%;vertical-align:middle;">
            <img src="cid:${categoryIconCid(icon.key)}" width="30" height="30" alt="" style="display:block;width:30px;height:30px;max-width:30px;margin:0 auto;border:0;">
          </td>
        </tr></table>
      </td>
    </tr>`;
};

/** The images an email carries: the logo, and the band's icon when there is no photo. */
const bandImages = (photoUrl?: string | null, category?: string | null) => [
  logoAttachment(),
  ...(photoUrl ? [] : [categoryIcon(category).attachment]),
];

/** The tear line, with the FoxPassport mark punched in its middle. */
/**
 * The tear line, with the FoxPassport mark punched in its middle and a
 * half-circle notch at each side, so the card reads as a tear-off ticket
 * (Gestalt: closure). The notches are white table cells with rounded
 * corners; Outlook squares them off, which still looks fine.
 */
const tearLine = () => `
    <tr>
      <td style="padding:14px 0 0;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
          <td width="14" height="28" style="width:14px;height:28px;background:#ffffff;border-radius:0 14px 14px 0;font-size:0;line-height:0;">&nbsp;</td>
          <td style="vertical-align:middle;padding-left:10px;"><div style="border-top:2px dashed ${CARD_LINE};height:0;line-height:0;font-size:0;">&nbsp;</div></td>
          <td width="34" align="center" style="vertical-align:middle;padding:0 6px;"><img src="cid:${LOGO_CID}" width="22" height="22" alt="" style="display:block;width:22px;height:22px;max-width:22px;border:0;border-radius:50%;"></td>
          <td style="vertical-align:middle;padding-right:10px;"><div style="border-top:2px dashed ${CARD_LINE};height:0;line-height:0;font-size:0;">&nbsp;</div></td>
          <td width="14" height="28" style="width:14px;height:28px;background:#ffffff;border-radius:14px 0 0 14px;font-size:0;line-height:0;">&nbsp;</td>
        </tr></table>
      </td>
    </tr>`;

const ticket = (
  stamp: string,
  eventName: string,
  rows: Row[],
  top: { photoUrl?: string | null; category?: string | null } = {},
) => `
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:separate;background:${CARD};border-radius:16px;margin:24px 0;">
    ${ticketTop(eventName, top.photoUrl, top.category)}
    <tr>
      <td style="padding:18px 24px 4px;">
        <div style="font-family:${MONO};font-size:11px;letter-spacing:2px;text-transform:uppercase;color:${LIME};">${esc(stamp)}</div>
        <div style="margin-top:10px;font-family:${DISPLAY};font-size:24px;line-height:1.25;font-weight:800;color:#ffffff;letter-spacing:-0.3px;">${esc(eventName)}</div>
      </td>
    </tr>
    ${tearLine()}
    <tr>
      <td style="padding:12px 24px 20px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${rows
          .filter((r) => r.value)
          .map(ticketRow)
          .join("")}
        </table>
      </td>
    </tr>
  </table>`;

/** The one lime button, as a table so Outlook keeps its shape. */
const button = (href: string, label: string) => `
  <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:8px auto 0;">
    <tr>
      <td style="border-radius:12px;background:${LIME};">
        <a href="${esc(href)}" style="display:inline-block;padding:15px 48px;font-family:${SANS};font-size:16px;font-weight:800;color:#000000;text-decoration:none;border-radius:12px;">${esc(label)}</a>
      </td>
    </tr>
  </table>`;

const textLink = (href: string, label: string) => `
  <p style="margin:14px 0 0;text-align:center;font-family:${SANS};font-size:14px;">
    <a href="${esc(href)}" style="color:${MUTED};text-decoration:underline;">${esc(label)}</a>
  </p>`;

/** The light grey box about the pass, a group of its own. */
const passBox = (html: string) => `
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:separate;background:#f4f4f6;border-radius:12px;margin:28px 0 0;">
    <tr>
      <td style="padding:16px 20px;">
        <div style="font-family:${SANS};font-size:14px;font-weight:700;color:${INK};">Your pass is your FoxPassport QR</div>
        <div style="margin-top:4px;font-family:${SANS};font-size:14px;line-height:1.55;color:${MUTED};">${html}</div>
      </td>
    </tr>
  </table>`;

const small = (html: string) =>
  `<p style="margin:24px 0 0;font-family:${SANS};font-size:12px;line-height:1.6;color:${FAINT};">${html}</p>`;

/** The invitation page with an answer ready to confirm there. */
const withAnswer = (link: string, answer: "accepted" | "declined") =>
  `${link}${link.includes("?") ? "&" : "?"}answer=${answer}`;

export interface GuestInvitationParams {
  to: string;
  guestFirstName: string;
  hostFirstName: string | null;
  eventName: string;
  startDate: string;
  city: string | null;
  placeName: string | null;
  /** At a private Place: the address needs the guest's account (api#840). */
  isPrivatePlace?: boolean;
  /** The invitation page, carrying the secret link token. */
  link: string;
  /** The invited email, masked, for the sign-up hint. */
  inviteEmail: string | null;
  /** The event's photo; without one, its category's band (design A2). */
  photoUrl?: string | null;
  category?: string | null;
  /** The host's profile photo; without one, their initial. */
  hostPhotoUrl?: string | null;
  /** Already on FoxPassport: no sign-up step, the pass is in their app. */
  hasAccount?: boolean;
}

/**
 * "You're invited". Both answers open the invitation page with that answer
 * ready to confirm there (decided 2026-12-04), so a link scanner opening
 * every link in an inbox can't answer for the guest.
 */
export function renderGuestInvitationEmail(
  p: GuestInvitationParams,
): EmailPayload {
  const host = p.hostFirstName ?? "Someone";
  const where = [p.placeName, p.city].filter(Boolean).join(" · ");
  const day = dayOf(p.startDate);
  const time = timeOf(p.startDate);
  const signUpTo = p.inviteEmail ? ` with ${p.inviteEmail}` : "";
  const passHtml = p.hasAccount
    ? "Say yes and your pass is ready in your FoxPassport app, plus a stamp for your passport after the event."
    : `Say yes, then sign up in the FoxPassport app${
        p.inviteEmail ? ` with ${bEmail(p.inviteEmail)}` : ""
      }. Your pass will be waiting there for the door, plus a stamp for your FoxPassport after the event.`;
  const passText = p.hasAccount
    ? "Your pass is your FoxPassport QR. Say yes and it's ready in your FoxPassport app."
    : `Your pass is your FoxPassport QR. Say yes, then sign up in the FoxPassport app${signUpTo}.`;
  const addressNote = p.isPrivatePlace
    ? "Exact address in FoxPassport once you say yes and sign in"
    : "Exact address once you say yes";
  const inner = `
    ${hostHeading(`${host} invited you`, `Hi ${p.guestFirstName}, you're on the guest list.`, host, p.hostPhotoUrl)}
    ${ticket(
      "Admit one · FoxPassport",
      p.eventName,
      [
        { label: "Date", value: day },
        { label: "Time", value: time },
        {
          label: "Where",
          value: where,
          note: addressNote,
        },
      ],
      { photoUrl: p.photoUrl, category: p.category },
    )}
    ${button(withAnswer(p.link, "accepted"), "I'm going")}
    ${textLink(withAnswer(p.link, "declined"), "Can't make it")}
    ${passBox(passHtml)}
    ${small("Not you? You can ignore this email.")}
  `;
  const text = [
    `${host} invited you to ${p.eventName}`,
    "",
    `Hi ${p.guestFirstName}, you're on the guest list.`,
    "",
    `Date:  ${day}`,
    `Time:  ${time}`,
    where
      ? `Where: ${where} (${addressNote[0].toLowerCase()}${addressNote.slice(1)})`
      : "",
    `Host:  ${host}`,
    "",
    `I'm going: ${withAnswer(p.link, "accepted")}`,
    `Can't make it: ${withAnswer(p.link, "declined")}`,
    "",
    passText,
    "",
    "Not you? You can ignore this email.",
  ]
    .filter((l, i, a) => l !== "" || a[i - 1] !== "")
    .join("\n");
  return {
    to: p.to,
    subject: `${host} invited you to ${p.eventName}`,
    html: wrapInvite(
      inner,
      `${host} invited you to ${p.eventName} on ${day}. Are you coming?`,
    ),
    text,
    inlineImages: bandImages(p.photoUrl, p.category),
  };
}

export interface InvitationAnswerParams {
  to: string;
  bookerFirstName: string | null;
  guestFirstName: string;
  eventName: string;
  startDate: string;
  accepted: boolean;
}

/** To the citizen who booked: a guest accepted or declined. */
export function renderInvitationAnswerEmail(
  p: InvitationAnswerParams,
): EmailPayload {
  const title = p.accepted
    ? `${p.guestFirstName} is coming`
    : `${p.guestFirstName} can't make it`;
  const when = formatManila(p.startDate);
  const verb = p.accepted ? "accepted" : "declined";
  const inner = `
    ${heading(title)}
    ${para(
      `Hi ${esc(p.bookerFirstName ?? "there")}, ${b(p.guestFirstName)} ${verb} your invitation to ${b(p.eventName)} on ${b(when)}.`,
    )}
    ${small("You can see everyone's answers on the booking's guest list.")}
  `;
  return {
    to: p.to,
    subject: `${title}: ${p.eventName}`,
    html: wrapInvite(inner, `${title} to ${p.eventName}.`),
    text: `${title}\n\nHi ${p.bookerFirstName ?? "there"}, ${p.guestFirstName} ${verb} your invitation to ${p.eventName} on ${when}.\n\nYou can see everyone's answers on the booking's guest list.`,
    inlineImages: [logoAttachment()],
  };
}

export interface GuestGoingParams {
  to: string;
  guestFirstName: string;
  hostFirstName: string | null;
  eventName: string;
  startDate: string;
  placeName: string | null;
  /**
   * A Venue's address. A private Place's never goes in an email (api#840), so
   * the old `address` key, which carried either, is not read: emails written
   * before this was released go out without one.
   */
  venueAddress?: string | null;
  isPrivatePlace?: boolean;
  inviteEmail: string | null;
  photoUrl?: string | null;
  category?: string | null;
  /** Already on FoxPassport: their pass is in the app, no sign-up. */
  hasAccount?: boolean;
}

/**
 * To the guest after accepting: the same ticket, now with a Venue's address or
 * where to find a private Place's, and how to get their pass. No QR in the email: the pass is the citizen's
 * personal QR in the app (decided 2026-12-04).
 */
export function renderGuestGoingEmail(p: GuestGoingParams): EmailPayload {
  const host = p.hostFirstName ?? "the host";
  const day = dayOf(p.startDate);
  const time = timeOf(p.startDate);
  const signUp =
    p.inviteEmail && !p.hasAccount
      ? `Get the FoxPassport app and sign up with ${bEmail(p.inviteEmail)}. Your pass is there, ready to be scanned at the door.`
      : "Open the FoxPassport app: your pass is there, ready to be scanned at the door.";
  const address =
    p.venueAddress ??
    (p.isPrivatePlace ? "Sign in to FoxPassport to see it" : "");
  const inner = `
    ${heading("You're going")}
    ${para(p.hasAccount ? `Hi ${esc(p.guestFirstName)}, ${esc(host)} knows you're coming. See you there.` : `Hi ${esc(p.guestFirstName)}, sign up and we'll tell ${esc(host)} you're coming.`, "0")}
    ${ticket(
      "Going · FoxPassport",
      p.eventName,
      [
        { label: "Date", value: day },
        { label: "Time", value: time },
        { label: "Place", value: p.placeName ?? "" },
        { label: "Address", value: address },
      ],
      { photoUrl: p.photoUrl, category: p.category },
    )}
    ${passBox(signUp)}
    ${small(`Plans changed? Open your invitation again to tell ${esc(host)}.`)}
  `;
  const text = [
    `You're going to ${p.eventName}`,
    "",
    p.hasAccount
      ? `Hi ${p.guestFirstName}, ${host} knows you're coming.`
      : `Hi ${p.guestFirstName}, sign up and we'll tell ${host} you're coming.`,
    "",
    `Date:    ${day}`,
    `Time:    ${time}`,
    p.placeName ? `Place:   ${p.placeName}` : "",
    address ? `Address: ${address}` : "",
    "",
    p.inviteEmail
      ? `Your pass is your FoxPassport QR: sign up in the FoxPassport app with ${p.inviteEmail}.`
      : "Your pass is your FoxPassport QR, in the FoxPassport app.",
    "",
    `Plans changed? Open your invitation again to tell ${host}.`,
  ]
    .filter((l, i, a) => l !== "" || a[i - 1] !== "")
    .join("\n");
  return {
    to: p.to,
    subject: `You're going to ${p.eventName}`,
    html: wrapInvite(inner, `You're on the list for ${p.eventName}, ${day}.`),
    text,
    inlineImages: bandImages(p.photoUrl, p.category),
  };
}

/** Date and time in one line, Manila time. */
function formatManila(iso: string) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return formatDate(iso);
  return `${dayOf(iso)}, ${timeOf(iso)}`;
}
