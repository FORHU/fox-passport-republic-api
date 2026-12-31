import type { VoiceRequest, VoiceRequestAudience } from "@prisma/client";
import { ROLE_LABELS } from "../../utils/role-labels";
import { AppError, notFound } from "../../utils/errors";
import { isFoxer } from "../../utils/foxers";
import { convertVoice } from "../../utils/voice";
import BlockRepo from "../block/block.repository";
import FeedRepo from "../feed/feed.repository";
import ConversationRepository from "../conversations/conversation.repository";
import NotificationService from "../notifications/user-notification.service";
import S3Svc from "../s3/s3.service";
import VoiceShopRepo from "../voice/voice-shop.repository";
import WalletReversalSvc from "../voice/wallet-reversal.service";
import VoiceRequestRepo, { type VoicePerson } from "./voice-request.repository";

// shortcut: requests are free while billing is set aside, bring the hold back
// with api#658 (accept, refund and sweep already work on a stored hold).
export const VOICE_REQUEST_PRICE = 0;
export const VOICE_REQUESTS_PER_DAY = 10;
export const VOICE_HELLO_MAX_SECONDS = 30;
const TTL_MS = 48 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const closed = () =>
  new AppError(
    "This citizen isn't taking voice requests from you.",
    403,
    "VOICE_REQUESTS_CLOSED",
  );

const answered = () =>
  new AppError(
    "This request was already answered or has expired.",
    409,
    "VOICE_REQUEST_CLOSED",
  );

const alreadyPending = () =>
  new AppError(
    "You already have a request waiting with this citizen.",
    409,
    "VOICE_REQUEST_PENDING",
  );

function canonicalPair(a: string, b: string): [string, string] {
  return a < b ? [a, b] : [b, a];
}

/** A request as the apps read it. */
function view(r: VoiceRequest) {
  const held = r.holdBought + r.holdEarned;
  return {
    id: r.id,
    fromId: r.fromId,
    toId: r.toId,
    sentAt: r.createdAt,
    heldTokens: held,
    status: r.status,
    answeredAt: r.answeredAt,
    chargedTokens: r.status === "accepted" ? held : 0,
  };
}

function person(p: VoicePerson) {
  // Event Coordinator isn't shown on a Voice card, as before (api#897).
  const roles = p.roleType.map((r) => ROLE_LABELS[r]).filter(Boolean);
  return {
    id: p.id,
    name: p.name,
    imageUrl: p.imgId ?? p.profile?.imgId ?? null,
    verified: !!p.identityVerifiedAt,
    roles: roles.length ? roles : ["Citizen"],
    isFoxer: isFoxer(p),
    intro: null,
  };
}

async function mayRequest(from: VoicePerson, to: VoicePerson) {
  // A chat with a Foxer is typed and free, so it needs no request.
  if (from.id === to.id || isFoxer(from) || isFoxer(to)) return false;
  if (to.voiceRequestsFrom === "nobody") return false;
  if (await BlockRepo.isBlockedEitherWay(from.id, to.id)) return false;
  if (
    to.voiceRequestsFrom === "following" &&
    !(await VoiceRequestRepo.follows(to.id, from.id))
  ) {
    return false;
  }
  return !(await VoiceRequestRepo.hasChat(...canonicalPair(from.id, to.id)));
}

function notify(
  userId: string,
  type: string,
  title: string,
  message: string,
  metadata: Record<string, string>,
) {
  NotificationService.create({
    userId,
    type,
    title,
    message,
    metadata,
  }).catch((e) =>
    console.warn("[VoiceRequest] Best-effort notification failed:", e),
  );
}

export default class VoiceRequestService {
  static async card(viewerId: string, userId: string) {
    const [viewer, other] = await Promise.all([
      VoiceRequestRepo.person(viewerId),
      VoiceRequestRepo.person(userId),
    ]);
    if (!viewer || !other) throw notFound("Citizen");
    if (await BlockRepo.isBlockedEitherWay(viewerId, userId)) {
      throw notFound("Citizen");
    }
    const [event, friends, following, open, pending, chat] = await Promise.all([
      VoiceRequestRepo.sharedEvent(viewerId, userId),
      VoiceRequestRepo.friendsInCommon(viewerId, userId),
      VoiceRequestRepo.follows(viewerId, userId),
      mayRequest(viewer, other),
      VoiceRequestRepo.hasPending(viewerId, userId),
      ConversationRepository.findByPair(...canonicalPair(viewerId, userId)),
    ]);
    return {
      ...person(other),
      sharedEvent: event
        ? {
            title: event.name,
            // shortcut: the date only, in Manila; send the start time and let
            // the app word it once events carry a timezone.
            when: event.startAt.toLocaleDateString("en-US", {
              weekday: "short",
              month: "short",
              day: "numeric",
              timeZone: "Asia/Manila",
            }),
          }
        : null,
      friendsInCommon: friends.map((f) => f.name),
      acceptsFrom: other.voiceRequestsFrom,
      canRequest: open && !pending,
      price: VOICE_REQUEST_PRICE,
      // The pair's chat, so the app opens it instead of offering a request.
      conversationId: chat?.id ?? null,
      following,
    };
  }

  static async audience(userId: string) {
    const me = await VoiceRequestRepo.person(userId);
    if (!me) throw notFound("Citizen");
    return { acceptsFrom: me.voiceRequestsFrom };
  }

  static async setAudience(userId: string, acceptsFrom: VoiceRequestAudience) {
    await VoiceRequestRepo.setAudience(userId, acceptsFrom);
    return { acceptsFrom };
  }

  static async send(
    fromId: string,
    toId: string,
    recording: Buffer,
    waveform: number[],
    contextPostId?: string,
  ) {
    const [from, to] = await Promise.all([
      VoiceRequestRepo.person(fromId),
      VoiceRequestRepo.person(toId),
    ]);
    if (!from || !to) throw notFound("Citizen");
    if (!(await mayRequest(from, to))) throw closed();
    if (await VoiceRequestRepo.hasPending(fromId, toId)) {
      throw alreadyPending();
    }

    // Only a post the sender can see is named to the recipient.
    const seenPostId =
      contextPostId && (await FeedRepo.findPostById(contextPostId, fromId))
        ? contextPostId
        : undefined;

    const { audio, durationSec } = await convertVoice(recording);
    if (durationSec > VOICE_HELLO_MAX_SECONDS + 0.5) {
      throw new AppError(
        `A hello can be at most ${VOICE_HELLO_MAX_SECONDS} seconds.`,
        400,
        "VOICE_TOO_LONG",
      );
    }
    const helloUrl = await S3Svc.uploadVoice(fromId, audio);
    let request: VoiceRequest;
    try {
      request = await VoiceRequestRepo.transaction(async (tx) => {
        // Locks the sender's row, so the daily count can't be raced.
        await tx.user.update({
          where: { id: fromId },
          data: { updatedAt: new Date() },
        });
        const sent = await VoiceRequestRepo.sentSince(
          tx,
          fromId,
          new Date(Date.now() - DAY_MS),
        );
        if (sent >= VOICE_REQUESTS_PER_DAY) {
          throw new AppError(
            "You've sent the most requests allowed for today.",
            429,
            "RATE_LIMITED",
          );
        }
        return VoiceRequestRepo.create(tx, {
          fromId,
          toId,
          contextPostId: seenPostId,
          helloUrl,
          helloDurationMs: Math.round(durationSec * 1000),
          helloWaveform: waveform,
          holdBought: 0,
          holdEarned: 0,
          expiresAt: new Date(Date.now() + TTL_MS),
        });
      });
    } catch (e) {
      await S3Svc.deleteVoice(fromId, helloUrl);
      // Two sends at once: the one-pending-per-pair index refused this one.
      if ((e as { code?: string }).code === "P2002") throw alreadyPending();
      throw e;
    }
    notify(
      toId,
      "voice:request",
      "New voice request",
      `${from.name} sent you a voice request.`,
      { requestId: request.id, authorId: fromId },
    );
    return view(request);
  }

  static async list(userId: string, box: "in" | "out", within24h: boolean) {
    const rows = await VoiceRequestRepo.list({
      ...(box === "in"
        ? { toId: userId, status: "pending", expiresAt: { gt: new Date() } }
        : { fromId: userId }),
      ...(within24h && {
        createdAt: { gte: new Date(Date.now() - DAY_MS) },
      }),
    });
    if (box === "out") {
      // The sender's own list: who each request went to, and when it closes.
      return Promise.all(
        rows.map(async (r) => {
          const to = await VoiceRequestRepo.person(r.toId);
          return {
            ...view(r),
            to: to ? person(to) : null,
            expiresAt: r.expiresAt,
          };
        }),
      );
    }
    return Promise.all(rows.map((r) => VoiceRequestService.detail(r)));
  }

  static async get(userId: string, id: string) {
    const request = await VoiceRequestRepo.find(id);
    if (!request || request.toId !== userId) throw notFound("Voice request");
    return VoiceRequestService.detail(request);
  }

  private static async detail(r: VoiceRequest) {
    const [from, foundIn, stamps] = await Promise.all([
      VoiceRequestRepo.person(r.fromId),
      r.contextPostId
        ? VoiceRequestRepo.eventNameOfPost(r.contextPostId)
        : null,
      VoiceRequestRepo.stampCount(r.fromId),
    ]);
    return {
      ...view(r),
      from: from ? person(from) : null,
      hello: {
        url: r.helloUrl,
        durationMs: r.helloDurationMs,
        waveform: r.helloWaveform,
        transcript: null,
      },
      foundIn,
      stamps,
    };
  }

  /** Charges the hold and opens the chat, with the hello as its first note. */
  static async accept(userId: string, id: string) {
    const request = await VoiceRequestRepo.find(id);
    if (!request || request.toId !== userId) throw notFound("Voice request");
    if (request.status !== "pending" || request.expiresAt <= new Date()) {
      throw answered();
    }
    if (await BlockRepo.isBlockedEitherWay(request.fromId, userId)) {
      throw closed();
    }
    const pair = canonicalPair(request.fromId, userId);
    const conversationId = await VoiceRequestRepo.transaction(async (tx) => {
      const chat = await VoiceRequestRepo.openChat(tx, ...pair, request.fromId);
      if (!(await VoiceRequestRepo.close(tx, id, "accepted", chat.id))) {
        throw answered();
      }
      await ConversationRepository.createMessage(
        {
          conversationId: chat.id,
          senderId: request.fromId,
          content: "",
          attachmentUrls: [request.helloUrl],
          voiceDurationMs: request.helloDurationMs,
          voiceWaveform: request.helloWaveform,
        },
        tx,
      );
      await VoiceRequestRepo.touchChat(tx, chat.id);
      if (request.holdEarned > 0) {
        await VoiceShopRepo.recordEarnedSpend(
          tx,
          request.fromId,
          request.holdEarned,
          "voice_request",
        );
      }
      return chat.id;
    });
    notify(
      request.fromId,
      "voice:request-accepted",
      "Voice request accepted",
      "Your voice request was accepted.",
      { conversationId, authorId: userId },
    );
    return { conversationId };
  }

  static async decline(userId: string, id: string) {
    const request = await VoiceRequestRepo.find(id);
    if (!request || request.toId !== userId) throw notFound("Voice request");
    if (!(await VoiceRequestService.refund(request, "declined"))) {
      throw answered();
    }
    notify(
      request.fromId,
      "voice:request-declined",
      "Voice request declined",
      "Your Tokens were returned.",
      { requestId: id },
    );
    return { id };
  }

  /** Closes a pending request and gives the hold back, once. */
  private static async refund(r: VoiceRequest, status: "declined" | "expired") {
    const refunded = await VoiceRequestRepo.transaction(async (tx) => {
      if (!(await VoiceRequestRepo.close(tx, r.id, status))) return false;
      await VoiceShopRepo.lockOwing(tx, r.fromId);
      await VoiceShopRepo.refundTokens(tx, r.fromId, {
        bought: r.holdBought,
        earned: r.holdEarned,
      });
      await WalletReversalSvc.afterReturn(
        tx,
        r.fromId,
        "token_pack",
        r.holdBought,
      );
      return true;
    });
    // Nobody will hear a hello that was turned down or ran out.
    if (refunded) await S3Svc.deleteVoice(r.fromId, r.helloUrl);
    return refunded;
  }

  /** A block ends any request waiting between the two. */
  static async declineBetween(a: string, b: string) {
    for (const r of await VoiceRequestRepo.pendingBetween(a, b)) {
      await VoiceRequestService.refund(r, "declined");
    }
  }

  /** Returns the Tokens of requests nobody answered in 48 hours. */
  static async sweep(now = new Date()) {
    let expired = 0;
    for (const r of await VoiceRequestRepo.overdue(now)) {
      try {
        if (await VoiceRequestService.refund(r, "expired")) expired++;
      } catch (e) {
        console.error(`[VoiceRequest] Could not expire ${r.id}:`, e);
      }
    }
    return expired;
  }
}
