import { createHash, randomBytes, randomInt, timingSafeEqual } from "crypto";
import type { BetterAuthPlugin } from "better-auth";
import { BASE_ERROR_CODES } from "better-auth";
import { APIError, createAuthEndpoint } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { parseUserOutput } from "better-auth/db";
import Joi from "joi";
import { joinName, namePartsJoi } from "../../utils/person-name";

/**
 * Sign-up with the email confirmed before the password (api#817):
 *
 * 1. POST /sign-up/start `{ email }` mails a 6-digit code.
 * 2. POST /sign-up/verify-email `{ email, otp }` checks it and answers with a
 *    one-time sign-up token.
 * 3. POST /sign-up/complete `{ email, token, firstName, middleName?, lastName,
 *    password }` creates the account, its email already verified, and signs
 *    in. It has no username: account setup asks for one (api#419).
 *
 * Better Auth's /sign-up/email needs the password first and mails the code
 * once the account exists, so the clients couldn't ask for the code before
 * the password. That route stays for clients not yet moved.
 *
 * Codes and tokens are kept like emailOTP's: in the verification table, as a
 * SHA-256 hash, and taken (deleted) atomically when they are spent, so one can
 * be accepted only once.
 */

export const SIGN_UP_OTP_EXPIRES_IN = 5 * 60;
export const SIGN_UP_OTP_ATTEMPTS = 5;
/** Time to choose a password once the code is accepted. */
export const SIGN_UP_TOKEN_EXPIRES_IN = 30 * 60;

export const SIGN_UP_ERRORS = {
  INVALID_OTP: "That code isn't right. Check it and try again.",
  OTP_EXPIRED: "That code has expired. Ask for a new one.",
  TOO_MANY_ATTEMPTS: "Too many wrong codes. Ask for a new one.",
  SIGN_UP_EXPIRED: "This sign-up has expired. Start again with your email.",
} as const;

const otpIdentifier = (email: string) => `sign-up-otp-${email}`;
const tokenIdentifier = (email: string) => `sign-up-token-${email}`;

const hash = (value: string) =>
  createHash("sha256").update(value).digest("base64url");

function sameHash(stored: string, plain: string) {
  const a = Buffer.from(stored);
  const b = Buffer.from(hash(plain));
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The stored value is `<hash>:<wrong attempts>`, as emailOTP keeps it. */
function splitValue(value: string): [string, number] {
  const at = value.lastIndexOf(":");
  if (at === -1) return [value, 0];
  return [value.slice(0, at), parseInt(value.slice(at + 1), 10) || 0];
}

const email = () =>
  Joi.string()
    .trim()
    .lowercase()
    .email()
    .required()
    .messages({ "string.email": "Enter a valid email address." });

const START_SCHEMA = Joi.object({ email: email() });

const VERIFY_SCHEMA = Joi.object({
  email: email(),
  otp: Joi.string().trim().required(),
});

const COMPLETE_SCHEMA = Joi.object({
  email: email(),
  token: Joi.string().required(),
  firstName: namePartsJoi.firstName().required(),
  middleName: namePartsJoi.middleName().optional(),
  lastName: namePartsJoi.lastName().required(),
  // The full policy runs in better-auth.ts's before hook.
  password: Joi.string().required(),
  rememberMe: Joi.boolean().optional(),
});

const badRequest = (message: string) =>
  new APIError("BAD_REQUEST", { message });

/**
 * The body, checked; a bad one is a 400 naming what is wrong and, in
 * `field`, the input it is about, so the form can show it there.
 */
function read<T>(schema: Joi.ObjectSchema, body: unknown): T {
  const { error, value } = schema.validate(body ?? {}, { stripUnknown: true });
  if (error) {
    throw new APIError("BAD_REQUEST", {
      message: error.message,
      field: error.details[0]?.path[0],
    });
  }
  return value as T;
}

export function signUpFirst(opts: {
  sendOTP: (args: { email: string; otp: string }) => Promise<void>;
}) {
  return {
    id: "sign-up-first",
    endpoints: {
      signUpStart: createAuthEndpoint(
        "/sign-up/start",
        { method: "POST" },
        async (ctx) => {
          const { email } = read<{ email: string }>(START_SCHEMA, ctx.body);
          if (await ctx.context.internalAdapter.findUserByEmail(email)) {
            throw APIError.from(
              "UNPROCESSABLE_ENTITY",
              BASE_ERROR_CODES.USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL,
            );
          }
          // A new code replaces the last one and any token not yet spent.
          await ctx.context.internalAdapter.deleteVerificationByIdentifier(
            otpIdentifier(email),
          );
          await ctx.context.internalAdapter.deleteVerificationByIdentifier(
            tokenIdentifier(email),
          );
          const otp = String(randomInt(0, 1_000_000)).padStart(6, "0");
          await ctx.context.internalAdapter.createVerificationValue({
            identifier: otpIdentifier(email),
            value: `${hash(otp)}:0`,
            expiresAt: new Date(Date.now() + SIGN_UP_OTP_EXPIRES_IN * 1000),
          });
          await opts.sendOTP({ email, otp });
          return ctx.json({ success: true });
        },
      ),

      signUpVerifyEmail: createAuthEndpoint(
        "/sign-up/verify-email",
        { method: "POST" },
        async (ctx) => {
          const { email, otp } = read<{ email: string; otp: string }>(
            VERIFY_SCHEMA,
            ctx.body,
          );
          const identifier = otpIdentifier(email);
          const adapter = ctx.context.internalAdapter;
          const existing = await adapter.findVerificationValue(identifier);
          if (existing && existing.expiresAt < new Date()) {
            await adapter.deleteVerificationByIdentifier(identifier);
            throw badRequest(SIGN_UP_ERRORS.OTP_EXPIRED);
          }
          // Taken before it is checked, so two requests can't both spend it.
          const consumed = await adapter.consumeVerificationValue(identifier);
          if (!consumed) throw badRequest(SIGN_UP_ERRORS.INVALID_OTP);
          const [stored, attempts] = splitValue(consumed.value);
          if (attempts >= SIGN_UP_OTP_ATTEMPTS) {
            throw new APIError("FORBIDDEN", {
              message: SIGN_UP_ERRORS.TOO_MANY_ATTEMPTS,
            });
          }
          if (!sameHash(stored, otp)) {
            // Put back with one more wrong attempt; the last one locks it.
            await adapter.createVerificationValue({
              identifier,
              value: `${stored}:${attempts + 1}`,
              expiresAt: consumed.expiresAt,
            });
            throw badRequest(SIGN_UP_ERRORS.INVALID_OTP);
          }
          const token = randomBytes(32).toString("base64url");
          await adapter.deleteVerificationByIdentifier(tokenIdentifier(email));
          await adapter.createVerificationValue({
            identifier: tokenIdentifier(email),
            value: hash(token),
            expiresAt: new Date(Date.now() + SIGN_UP_TOKEN_EXPIRES_IN * 1000),
          });
          return ctx.json({ token });
        },
      ),

      signUpComplete: createAuthEndpoint(
        "/sign-up/complete",
        { method: "POST" },
        async (ctx) => {
          const { email, token, password, rememberMe, ...names } = read<{
            email: string;
            token: string;
            firstName: string;
            middleName?: string | null;
            lastName: string;
            password: string;
            rememberMe?: boolean;
          }>(COMPLETE_SCHEMA, ctx.body);

          const adapter = ctx.context.internalAdapter;
          const identifier = tokenIdentifier(email);
          const pending = await adapter.findVerificationValue(identifier);
          if (!pending) throw badRequest(SIGN_UP_ERRORS.SIGN_UP_EXPIRED);
          if (pending.expiresAt < new Date()) {
            await adapter.deleteVerificationByIdentifier(identifier);
            throw badRequest(SIGN_UP_ERRORS.SIGN_UP_EXPIRED);
          }
          // A wrong token leaves the right one in place for its owner.
          if (!sameHash(pending.value, token)) {
            throw badRequest(SIGN_UP_ERRORS.SIGN_UP_EXPIRED);
          }
          if (await adapter.findUserByEmail(email)) {
            throw APIError.from(
              "UNPROCESSABLE_ENTITY",
              BASE_ERROR_CODES.USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL,
            );
          }
          // Hashed before anything is written, so a failure here leaves
          // nothing behind. Taken last: a token is spent only by a sign-up
          // that is going ahead.
          const passwordHash = await ctx.context.password.hash(password);
          if (!(await adapter.consumeVerificationValue(identifier))) {
            throw badRequest(SIGN_UP_ERRORS.SIGN_UP_EXPIRED);
          }

          const middleName = names.middleName || null;
          let user;
          try {
            user = await adapter.createUser(
              {
                email,
                name: joinName({ ...names, middleName }),
                firstName: names.firstName,
                middleName,
                lastName: names.lastName,
                // The code mailed to it proved it theirs.
                emailVerified: true,
              },
              { method: "email-password" },
            );
          } catch (e) {
            if (e instanceof APIError) throw e;
            ctx.context.logger.error("Failed to create user", e);
            throw APIError.from(
              "UNPROCESSABLE_ENTITY",
              BASE_ERROR_CODES.FAILED_TO_CREATE_USER,
            );
          }
          if (!user) {
            throw APIError.from(
              "UNPROCESSABLE_ENTITY",
              BASE_ERROR_CODES.FAILED_TO_CREATE_USER,
            );
          }
          await adapter.linkAccount({
            userId: user.id,
            providerId: "credential",
            accountId: user.id,
            password: passwordHash,
          });

          const session = await adapter.createSession(
            user.id,
            rememberMe === false,
          );
          if (!session) {
            throw APIError.from(
              "BAD_REQUEST",
              BASE_ERROR_CODES.FAILED_TO_CREATE_SESSION,
            );
          }
          await setSessionCookie(ctx, { session, user }, rememberMe === false);
          return ctx.json({
            token: session.token,
            user: parseUserOutput(ctx.context.options, user),
          });
        },
      ),
    },
  } satisfies BetterAuthPlugin;
}
