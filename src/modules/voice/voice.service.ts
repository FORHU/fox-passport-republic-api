import { AppError, notFound } from "../../utils/errors";
import type { AppTransactionClient } from "../../utils/prisma";
import RewardSettingsService from "../reward-settings/reward-settings.service";
import VoiceRepo from "./voice.repository";
import VoiceShopRepo from "./voice-shop.repository";
import WalletReversalSvc from "./wallet-reversal.service";

/** What the payment rules read from a private chat between two citizens. */
export interface PaidChat {
  id: string;
  initiatorId: string;
  voicePayerId?: string | null;
  voicePayingStoppedAt?: Date | null;
}

type Reason = "VOICE_EMPTY" | "VOICE_PAYER_STOPPED" | "VOICE_WAIT_FOR_PAYER";

export interface VoiceState {
  charged: true;
  payerIsMe: boolean;
  /** Shown to the person paying only. */
  remaining: number | null;
  stopped: boolean;
  canSend: boolean;
  canTakeOver: boolean;
  reason: Reason | null;
}

const payerOf = (chat: Omit<PaidChat, "id">) =>
  chat.voicePayerId ?? chat.initiatorId;

function refusal(reason: Reason, payerIsMe: boolean) {
  if (reason === "VOICE_EMPTY") {
    return new AppError(
      payerIsMe
        ? "You have no voice messages left. Buy a package to keep talking."
        : "This chat has no voice messages left.",
      402,
      reason,
    );
  }
  return new AppError(
    reason === "VOICE_PAYER_STOPPED"
      ? "Paying for this chat is paused."
      : "You can reply once they've sent a voice message.",
    403,
    reason,
  );
}

function decide(
  userId: string,
  chat: PaidChat,
  balances: Map<string, number>,
  charged: Set<string>,
): VoiceState {
  const payer = payerOf(chat);
  const payerIsMe = payer === userId;
  const stopped = !!chat.voicePayingStoppedAt;
  const left = balances.get(payer) ?? 0;
  // The other person only spends the payer's messages once the payer has.
  const reason: Reason | null = stopped
    ? "VOICE_PAYER_STOPPED"
    : left < 1
      ? "VOICE_EMPTY"
      : !payerIsMe && !charged.has(`${chat.id}:${payer}`)
        ? "VOICE_WAIT_FOR_PAYER"
        : null;
  return {
    charged: true,
    payerIsMe,
    remaining: payerIsMe ? left : null,
    stopped,
    canSend: reason === null,
    canTakeOver:
      !payerIsMe && (stopped || left < 1) && (balances.get(userId) ?? 0) > 0,
    reason,
  };
}

/** Someone's recording costs the payer one message (api#658). */
export default class VoiceService {
  /** Off until packages can be bought (api#659). */
  static async chargingOn() {
    return (await RewardSettingsService.get("voice.chargingEnabled")) === 1;
  }

  /** Each chat's payment state, for the inbox. Empty while charging is off. */
  static async states(userId: string, chats: PaidChat[]) {
    const states = new Map<string, VoiceState>();
    if (!(await VoiceService.chargingOn())) return states;
    const [balances, charged] = await Promise.all([
      VoiceRepo.balances([userId, ...chats.map(payerOf)]),
      VoiceRepo.charged(chats.map((c) => c.id)),
    ]);
    for (const chat of chats) {
      states.set(chat.id, decide(userId, chat, balances, charged));
    }
    return states;
  }

  static async stateOf(userId: string, chat: PaidChat) {
    return (await VoiceService.states(userId, [chat])).get(chat.id) ?? null;
  }

  /** Refuses early, before a recording is converted and stored. */
  static async assertCanSend(userId: string, chat: PaidChat) {
    const state = await VoiceService.stateOf(userId, chat);
    if (state?.reason) throw refusal(state.reason, state.payerIsMe);
  }

  /** The message already saved for this retried request, if any. */
  static async sentWith(
    senderId: string,
    conversationId: string,
    clientKey: string,
  ) {
    const entry = await VoiceRepo.findByKey(`spend:${senderId}:${clientKey}`);
    return entry?.conversationId === conversationId ? entry.messageId : null;
  }

  /**
   * Takes one message from the payer and saves the recording together, so
   * nothing is counted when either fails and two sends can't share the last
   * one.
   */
  static sendCharged<T extends { id: string }>(
    conversationId: string,
    senderId: string,
    clientKey: string | undefined,
    save: (tx: AppTransactionClient) => Promise<T>,
  ) {
    return VoiceRepo.transaction(async (tx) => {
      const chat = await VoiceRepo.payer(tx, conversationId);
      if (!chat) throw notFound("Conversation");
      const payer = payerOf(chat);
      if (chat.voicePayingStoppedAt) {
        throw refusal("VOICE_PAYER_STOPPED", payer === senderId);
      }
      if (!(await VoiceRepo.take(tx, payer))) {
        throw refusal("VOICE_EMPTY", payer === senderId);
      }
      // Again under the lock: the payer may have just changed.
      if (
        payer !== senderId &&
        !(await VoiceRepo.hasSpent(tx, conversationId, payer))
      ) {
        throw refusal("VOICE_WAIT_FOR_PAYER", false);
      }
      const message = await save(tx);
      await VoiceRepo.record(tx, {
        userId: payer,
        delta: -1,
        type: "spend",
        conversationId,
        messageId: message.id,
        key: `spend:${senderId}:${clientKey ?? message.id}`,
      });
      return message;
    });
  }

  /** The payer stops or resumes; the other person takes over. */
  static async setPayer(
    userId: string,
    chat: PaidChat,
    action: "stop" | "resume" | "take",
  ) {
    const payer = payerOf(chat);
    if (action !== "take") {
      if (payer !== userId) {
        throw new AppError("Only the person paying can do that.", 403);
      }
      await VoiceRepo.setPaying(chat.id, {
        voicePayingStoppedAt: action === "stop" ? new Date() : null,
      });
      return;
    }
    if (payer === userId) {
      throw new AppError("You're already paying for this chat.", 400);
    }
    const balances = await VoiceRepo.balances([userId, payer]);
    if (!chat.voicePayingStoppedAt && (balances.get(payer) ?? 0) > 0) {
      throw new AppError("They're still paying for this chat.", 409);
    }
    if ((balances.get(userId) ?? 0) < 1) {
      throw refusal("VOICE_EMPTY", true);
    }
    const done = await VoiceRepo.setPaying(
      chat.id,
      { voicePayerId: userId, voicePayingStoppedAt: null },
      chat.voicePayerId ?? null,
    );
    if (done.count === 0) {
      throw new AppError("This chat's payer just changed. Try again.", 409);
    }
  }

  /** Gives back everything spent in a chat to whoever paid it. */
  private static async giveBack(
    tx: AppTransactionClient,
    conversationId: string,
  ) {
    for (const { userId, spent } of await VoiceRepo.netSpent(
      tx,
      conversationId,
    )) {
      const before = await VoiceRepo.returnsSoFar(tx, conversationId, userId);
      await VoiceShopRepo.lockOwing(tx, userId);
      await VoiceRepo.give(tx, userId, spent);
      // Two returns at once make the same key, so only one is kept.
      await VoiceRepo.record(tx, {
        userId,
        delta: spent,
        type: "returned",
        conversationId,
        key: `return:${conversationId}:${userId}:${before}`,
      });
      await WalletReversalSvc.afterReturn(tx, userId, "voice_package", spent);
    }
  }

  /**
   * Deletes a declined message request and returns what it cost. False when
   * there was no request of theirs to decline.
   */
  static declineRequest(conversationId: string, userId: string) {
    return VoiceRepo.transaction(async (tx) => {
      // Deleted first, so two declines at once return the messages once. The
      // history has no link to the chat and stays.
      if (!(await VoiceRepo.deleteRequest(tx, conversationId, userId))) {
        return false;
      }
      await VoiceService.giveBack(tx, conversationId);
      return true;
    });
  }

  /** Blocking someone's request counts as declining it; the chat stays. */
  static returnBlockedRequest(blockerId: string, blockedId: string) {
    return VoiceRepo.transaction(async (tx) => {
      const request = await VoiceRepo.pendingRequest(tx, {
        initiatorId: blockedId,
        OR: [{ userAId: blockerId }, { userBId: blockerId }],
      });
      if (request) await VoiceService.giveBack(tx, request.id);
    });
  }

  static async balance(userId: string) {
    const [balances, history] = await Promise.all([
      VoiceRepo.balances([userId]),
      VoiceRepo.history(userId),
    ]);
    return { remaining: balances.get(userId) ?? 0, history };
  }
}
