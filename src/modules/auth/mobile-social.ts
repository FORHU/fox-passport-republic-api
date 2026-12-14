import crypto from "crypto";
import express, { Request, Response } from "express";
import { fromNodeHeaders } from "better-auth/node";
import { auth } from "../../infrastructure/auth/better-auth";
import { prisma } from "../../utils/prisma";
import { MOBILE_REDIRECT_ORIGINS, isDev } from "../../config";

/**
 * Google and Facebook sign-in for the mobile app, in the phone's browser
 * (api#766). The app opens `start` there; Better Auth runs the provider's
 * normal browser sign-in; `complete` turns the session it made into a
 * one-time code and sends the browser back to the app, which swaps the code
 * for the session at `exchange`. The session token never goes through a URL.
 */
const PROVIDERS = new Set(["google", "facebook"]);
const CODE_TTL_MS = 60_000;
const IDENT = "mobile-social:";
const BASE = "/api/v1/auth/mobile-social";

const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex");

/**
 * The app's redirect origin if allowed, else the first allowed one. While
 * developing, the Flutter web app on localhost (any port) is allowed too.
 */
export function appOrigin(asked: unknown): string {
  const wanted = typeof asked === "string" ? asked.replace(/\/+$/, "") : "";
  if (MOBILE_REDIRECT_ORIGINS.includes(wanted)) return wanted;
  if (isDev && /^http:\/\/(localhost|127\.0\.0\.1):\d{2,5}$/.test(wanted)) {
    return wanted;
  }
  return MOBILE_REDIRECT_ORIGINS[0];
}

// A web page returns to the app's own `auth.html`; a phone, to its URL scheme.
const backToApp = (
  res: Response,
  origin: string,
  provider: string,
  params: Record<string, string>,
) => {
  const path = origin.startsWith("http")
    ? "/auth.html"
    : `/auth/${provider}/callback`;
  return res.redirect(302, `${origin}${path}?${new URLSearchParams(params)}`);
};

const router = express.Router();

// The browser starts here, so the sign-in's state cookie lives in the
// browser that the provider sends back.
router.get("/start/:provider", async (req: Request, res: Response) => {
  const provider = String(req.params.provider);
  if (!PROVIDERS.has(provider)) return res.status(404).json({ success: false });
  const origin = appOrigin(req.query.redirect);
  const back = `${BASE}/complete?p=${provider}&r=${encodeURIComponent(origin)}`;
  try {
    const out = await auth.api.signInSocial({
      body: { provider, callbackURL: back, errorCallbackURL: back },
      headers: fromNodeHeaders(req.headers),
      asResponse: true,
    });
    out.headers.getSetCookie().forEach((c) => res.append("Set-Cookie", c));
    const { url } = (await out.json()) as { url?: string };
    if (!url) return backToApp(res, origin, provider, { error: "not_set_up" });
    return res.redirect(302, url);
  } catch {
    return backToApp(res, origin, provider, { error: "not_set_up" });
  }
});

// Better Auth sends the browser here once the provider is done.
router.get("/complete", async (req: Request, res: Response) => {
  const provider = PROVIDERS.has(String(req.query.p))
    ? String(req.query.p)
    : "google";
  const origin = appOrigin(req.query.r);
  if (req.query.error) {
    return backToApp(res, origin, provider, {
      error: String(req.query.error).slice(0, 80),
    });
  }
  const session = await auth.api
    .getSession({ headers: fromNodeHeaders(req.headers) })
    .catch(() => null);
  if (!session?.session?.token) {
    return backToApp(res, origin, provider, { error: "no_session" });
  }
  const code = crypto.randomBytes(32).toString("base64url");
  await prisma.verification.create({
    data: {
      identifier: IDENT + sha(code),
      value: session.session.token,
      expiresAt: new Date(Date.now() + CODE_TTL_MS),
    },
  });
  // The browser keeps no session of its own: the app has it now.
  for (const name of ["session_token", "session_data", "dont_remember"]) {
    for (const prefix of ["", "__Secure-"]) {
      res.clearCookie(`${prefix}better-auth.${name}`, { path: "/" });
    }
  }
  return backToApp(res, origin, provider, { xc: code });
});

// The app swaps its code for the session, once.
router.post("/exchange", async (req: Request, res: Response) => {
  const code = typeof req.body?.code === "string" ? req.body.code : "";
  if (!code || code.length > 128) {
    return res.status(400).json({ success: false, message: "Invalid code" });
  }
  const identifier = IDENT + sha(code);
  const row = await prisma.verification.findFirst({
    where: { identifier, expiresAt: { gt: new Date() } },
  });
  // Deleting is the claim: of two requests with the same code, one wins.
  const claimed = row
    ? await prisma.verification.deleteMany({ where: { id: row.id } })
    : { count: 0 };
  if (!row || claimed.count !== 1) {
    return res
      .status(400)
      .json({ success: false, message: "This sign-in has expired." });
  }
  const live = await auth.api
    .getSession({
      headers: new Headers({ authorization: `Bearer ${row.value}` }),
    })
    .catch(() => null);
  if (!live) {
    return res
      .status(400)
      .json({ success: false, message: "This sign-in has expired." });
  }
  return res.status(200).json({ token: live.session.token, user: live.user });
});

export default router;
