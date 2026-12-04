import { wrapEmail, escapeHtml, formatDate, EmailPayload } from "./base";

/**
 * Guest invitation emails (api#570), rendered for the outbox. The invitation
 * itself never carries an address, other guests or a price: its params have
 * no field for them.
 */

const H1 =
  "margin: 0 0 8px; font-size: 26px; font-weight: 800; color: #111114; letter-spacing: -0.5px;";
const P =
  "margin: 0 0 16px; font-size: 15px; color: #55555c; line-height: 1.6;";
const SMALL = "margin: 0; font-size: 13px; color: #9a9aa2; line-height: 1.6;";
const BUTTON =
  "display:inline-block;padding:14px 32px;border-radius:12px;font-size:15px;font-weight:700;text-decoration:none;background:#d4ff00;color:#111114;border:1px solid #9fbf00;";

const strong = (s: string) =>
  `<strong style="color:#111114;">${escapeHtml(s)}</strong>`;

const button = (href: string, label: string) => `
    <p style="margin: 24px 0;">
      <a href="${escapeHtml(href)}" style="${BUTTON}">${escapeHtml(label)}</a>
    </p>`;

export interface GuestInvitationParams {
  to: string;
  guestFirstName: string;
  hostFirstName: string | null;
  eventName: string;
  startDate: string;
  city: string | null;
  placeName: string | null;
  /** The invitation page, carrying the secret link token. */
  link: string;
  /** The invited email, masked, for the sign-up hint. */
  inviteEmail: string | null;
}

/** "You're invited": the secure link, and how to get a pass after saying yes. */
export function renderGuestInvitationEmail(
  p: GuestInvitationParams,
): EmailPayload {
  const host = p.hostFirstName ?? "Someone";
  const where = [p.placeName, p.city].filter(Boolean).join(" · ");
  const inner = `
    <h1 style="${H1}">You're invited</h1>

    <p style="${P}">
      Hi ${escapeHtml(p.guestFirstName)}, ${strong(host)} invited you to ${strong(p.eventName)}
      on ${strong(formatDate(p.startDate))}${where ? `, ${escapeHtml(where)}` : ""}.
    </p>

    <p style="${P}">Let ${escapeHtml(host)} know if you're coming.</p>
    ${button(p.link, "Open invitation")}

    <p style="${P}">
      If you're going, your pass is your FoxPassport QR: sign up${
        p.inviteEmail ? ` with ${strong(p.inviteEmail)}` : ""
      } in the FoxPassport app and it's ready for you.
    </p>

    <p style="${SMALL}">
      Not you? You can ignore this email, or
      <a href="${escapeHtml(p.link)}" style="color:#55555c;">tell ${escapeHtml(host)} you can't make it</a>.
    </p>
  `;
  return {
    to: p.to,
    subject: `${host} invited you to ${p.eventName}`,
    html: wrapEmail(inner, true),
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
  const inner = `
    <h1 style="${H1}">${escapeHtml(title)}</h1>

    <p style="${P}">
      Hi ${escapeHtml(p.bookerFirstName ?? "there")}, ${strong(p.guestFirstName)}
      ${p.accepted ? "accepted" : "declined"} your invitation to ${strong(p.eventName)}
      on ${strong(formatDate(p.startDate))}.
    </p>

    <p style="${SMALL}">You can see everyone's answers on the booking's guest list.</p>
  `;
  return {
    to: p.to,
    subject: `${title}: ${p.eventName}`,
    html: wrapEmail(inner, false),
  };
}

export interface GuestGoingParams {
  to: string;
  guestFirstName: string;
  hostFirstName: string | null;
  eventName: string;
  startDate: string;
  placeName: string | null;
  address: string | null;
  inviteEmail: string | null;
}

/**
 * To the guest after accepting: where it is, and how to get their pass. No
 * QR in the email: the pass is the citizen's personal QR in the app
 * (decided 2026-12-04).
 */
export function renderGuestGoingEmail(p: GuestGoingParams): EmailPayload {
  const where = [p.placeName, p.address].filter(Boolean).join(", ");
  const inner = `
    <h1 style="${H1}">You're going</h1>

    <p style="${P}">
      Hi ${escapeHtml(p.guestFirstName)}, you're on the list for ${strong(p.eventName)}
      on ${strong(formatDate(p.startDate))}.
    </p>

    ${where ? `<p style="${P}">Where: ${strong(where)}</p>` : ""}

    <p style="${P}">
      Your pass is your FoxPassport QR, scanned at the door. Get the FoxPassport
      app and sign up${p.inviteEmail ? ` with ${strong(p.inviteEmail)}` : ""}, and
      it's ready for you.
    </p>

    <p style="${SMALL}">
      Plans changed? Open your invitation again to tell ${escapeHtml(p.hostFirstName ?? "the host")}.
    </p>
  `;
  return {
    to: p.to,
    subject: `You're going to ${p.eventName}`,
    html: wrapEmail(inner, true),
  };
}
