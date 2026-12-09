import crypto from "crypto";
import { Prisma } from "@prisma/client";
import { FRONTEND_URL } from "../../config";
import { AppError } from "../../utils/errors";
import PersonalCodeRepo from "./personal-code.repository";
import BlockRepo from "../block/block.repository";

/** 16 random bytes in hex, the same shape the database default makes. */
const CODE_SHAPE = /^[a-f0-9]{32}$/;
const MAX_TRIES = 3;

/** One answer for every code that doesn't work, so a code reveals nothing. */
const notFound = () =>
  new AppError("This code was not found.", 404, "PERSONAL_CODE_NOT_FOUND");

/** The link the QR holds. */
export const personalCodeLink = (code: string) => `${FRONTEND_URL}/u/${code}`;

export default class PersonalCodeService {
  /** The signed-in citizen's own code and the link their QR holds. */
  static async mine(userId: string) {
    const code = await PersonalCodeRepo.codeOf(userId);
    if (!code) throw notFound();
    return { code, url: personalCodeLink(code) };
  }

  /** A new code; the old one stops working at once. Only the owner calls this. */
  static async replace(userId: string) {
    for (let i = 0; i < MAX_TRIES; i++) {
      try {
        const code = await PersonalCodeRepo.setCode(
          userId,
          crypto.randomBytes(16).toString("hex"),
        );
        return { code, url: personalCodeLink(code) };
      } catch (e) {
        const clash =
          e instanceof Prisma.PrismaClientKnownRequestError &&
          e.code === "P2002";
        if (!clash) throw e;
      }
    }
    throw new AppError("Could not make a new code. Try again.", 503);
  }

  /**
   * Who a code belongs to, for the public page: name and photo only. Someone
   * who blocked or is blocked by the viewer is not found. A malformed code is
   * refused without touching the database.
   */
  static async publicProfile(code: string, viewerId?: string) {
    if (!CODE_SHAPE.test(code)) throw notFound();
    const user = await PersonalCodeRepo.findPublicByCode(code);
    if (!user) throw notFound();
    if (viewerId && (await BlockRepo.isBlockedEitherWay(viewerId, user.id))) {
      throw notFound();
    }
    return {
      name: user.name,
      photo: user.profile?.imgId ?? user.imgId ?? null,
    };
  }
}
