import { Prisma } from "@prisma/client";
import { AppTransactionClient } from "../../utils/prisma";
import { OUTBOX_ENCRYPTION_KEY } from "../../config";
import { decryptToken, encryptToken } from "../../utils/token-crypto";
import { deliverEmail, EmailPayload } from "../../utils/emails/base";
import {
  renderGuestEventCancelledEmail,
  renderGuestEventMovedEmail,
  SendGuestEventCancelledParams,
  SendGuestEventMovedParams,
} from "../../utils/emails/cancellation";
import {
  renderGuestGoingEmail,
  renderGuestInvitationEmail,
  renderInvitationAnswerEmail,
  GuestGoingParams,
  GuestInvitationParams,
  InvitationAnswerParams,
} from "../../utils/emails/invitation";
import EmailOutboxRepo, { OutboxRow } from "./email-outbox.repository";

/**
 * The email outbox (api#570): emails are written with the change that causes
 * them and sent by the email-outbox job, with retries and backoff, never
 * twice. Any email can use it: add a kind below with its template.
 */

type Data<T> = Omit<T, "to">;

/** An email to write to the outbox, by kind, with what its template needs. */
export type OutboxEmail = {
  to: string;
  dedupeKey: string;
  /** Not sent before this time; default is now. */
  sendAfter?: Date;
} & (
  | { kind: "guest_invitation"; data: Data<GuestInvitationParams> }
  | { kind: "invitation_answer"; data: Data<InvitationAnswerParams> }
  | { kind: "guest_going"; data: Data<GuestGoingParams> }
  | { kind: "guest_event_cancelled"; data: Data<SendGuestEventCancelledParams> }
  | { kind: "guest_event_moved"; data: Data<SendGuestEventMovedParams> }
);

type Payload = Record<string, unknown>;

/**
 * How each kind is stored and rendered. `seal` runs before the row is
 * written and `open` before it is rendered: the invitation link is the one
 * secret, encrypted in between.
 */
const KINDS: Record<
  OutboxEmail["kind"],
  {
    seal?: (data: Payload) => Payload;
    render: (to: string, data: Payload) => EmailPayload;
  }
> = {
  guest_invitation: {
    seal: (d) => ({
      ...d,
      link: encryptToken(String(d.link), OUTBOX_ENCRYPTION_KEY),
    }),
    render: (to, d) =>
      renderGuestInvitationEmail({
        ...(d as unknown as Data<GuestInvitationParams>),
        link: decryptToken(String(d.link), OUTBOX_ENCRYPTION_KEY),
        to,
      }),
  },
  invitation_answer: {
    render: (to, d) =>
      renderInvitationAnswerEmail({
        ...(d as unknown as Data<InvitationAnswerParams>),
        to,
      }),
  },
  guest_going: {
    render: (to, d) =>
      renderGuestGoingEmail({
        ...(d as unknown as Data<GuestGoingParams>),
        to,
      }),
  },
  guest_event_cancelled: {
    render: (to, d) =>
      renderGuestEventCancelledEmail({
        ...(d as unknown as Data<SendGuestEventCancelledParams>),
        to,
      }),
  },
  guest_event_moved: {
    render: (to, d) =>
      renderGuestEventMovedEmail({
        ...(d as unknown as Data<SendGuestEventMovedParams>),
        to,
      }),
  },
};

/** Minutes to wait after each failed attempt; the last repeats. */
const BACKOFF_MINUTES = [1, 5, 15, 60, 180, 360, 720];
/** About two days of trying, then the row is kept as `dead`. */
export const MAX_ATTEMPTS = 10;
const LEASE_MS = 5 * 60_000;
const BATCH = 20;

export function nextAttemptAfter(attempts: number, now: Date): Date | null {
  if (attempts >= MAX_ATTEMPTS) return null;
  const minutes =
    BACKOFF_MINUTES[Math.min(attempts - 1, BACKOFF_MINUTES.length - 1)];
  return new Date(now.getTime() + minutes * 60_000);
}

export default class EmailOutboxSvc {
  /**
   * Writes emails to send. Pass the transaction of the change that causes
   * them. An email already written under the same `dedupeKey` is not
   * written again. Returns how many were new.
   */
  static async enqueue(emails: OutboxEmail[], tx?: AppTransactionClient) {
    return EmailOutboxRepo.enqueue(
      emails.map((e) => {
        const data = e.data as unknown as Payload;
        const seal = KINDS[e.kind].seal;
        return {
          kind: e.kind,
          to: e.to,
          dedupeKey: e.dedupeKey,
          ...(e.sendAfter ? { nextAttemptAt: e.sendAfter } : {}),
          payload: (seal ? seal(data) : data) as Prisma.InputJsonValue,
        };
      }),
      tx,
    );
  }

  /** Stops emails still waiting under keys starting with `dedupePrefix`. */
  static async cancelPending(
    dedupePrefix: string,
    reason: string,
    tx?: AppTransactionClient,
  ) {
    return EmailOutboxRepo.cancelPending(dedupePrefix, reason, tx);
  }

  /**
   * Sends what is due, once. Each row is sent with its id as the idempotency
   * key, so a row taken again after a sender died mid-send isn't delivered
   * twice. Returns how many were sent and how many failed.
   */
  static async runOnce(now = new Date()) {
    const rows = await EmailOutboxRepo.takeDue(
      now,
      new Date(now.getTime() + LEASE_MS),
      BATCH,
    );
    let sent = 0;
    let failed = 0;
    for (const row of rows) {
      if (await this.sendOne(row, now)) sent++;
      else failed++;
    }
    return { sent, failed };
  }

  private static async sendOne(row: OutboxRow, now: Date): Promise<boolean> {
    const attempts = row.attempts + 1;
    let email: EmailPayload;
    try {
      const kind = KINDS[row.kind as OutboxEmail["kind"]];
      if (!kind || !row.payload) throw new Error(`Can't render "${row.kind}"`);
      email = kind.render(row.to, row.payload as Payload);
    } catch (e) {
      // Retrying won't make a broken row render.
      await EmailOutboxRepo.markFailed(row.id, `render: ${message(e)}`, null);
      console.error(`[outbox] ${row.kind} ${row.id} can't be rendered`, e);
      return false;
    }
    try {
      const providerId = await deliverEmail(email, row.id);
      await EmailOutboxRepo.markSent(row.id, providerId, now);
      return true;
    } catch (e) {
      const next = nextAttemptAfter(attempts, now);
      await EmailOutboxRepo.markFailed(row.id, message(e), next);
      console.error(
        `[outbox] ${row.kind} ${row.id} failed (attempt ${attempts})${next ? "" : ", giving up"}`,
        message(e),
      );
      return false;
    }
  }
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
