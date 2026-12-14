// src/app.ts
import express from "express";
import rateLimit from "express-rate-limit";
import { createRateLimitStore } from "./utils/rate-limit-store";
import helmet from "helmet";
import router from "./routes";
import { isDev, CORS_ORIGINS } from "./config";
import { createErrorHandler } from "./middleware/error.middleware";
import cors from "cors";
import setup from "./setup";
import { toNodeHandler } from "better-auth/node";
import { auth } from "./infrastructure/auth/better-auth";
import mobileSocialRouter from "./modules/auth/mobile-social";
import {
  loginRateLimit,
  registerRateLimit,
  verificationOtpSendRateLimit,
  resetOtpSendRateLimit,
  otpVerifyRateLimit,
} from "./middleware/rate-limit.middleware";

const app = express();

app.set("trust proxy", 1);

// CORS configuration — all allowed origins come from CORS_ORIGIN in .env.
// In development the LOCAL_ORIGIN regex below also accepts any loopback or
// private-LAN address, so changing the front-end port doesn't require a code
// edit here. Add explicit origins only if you need them in production.
const allowedOrigins = [...CORS_ORIGINS];

// In development also accept any loopback or private-LAN origin, so changing the
// front-end port (or opening the app via a LAN IP on a phone) doesn't require
// editing this list and restarting the API.
const LOCAL_ORIGIN =
  /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3})(:\d+)?$/;

app.use(
  cors({
    origin: (origin, callback) => {
      if (
        !origin ||
        allowedOrigins.includes(origin) ||
        (isDev && LOCAL_ORIGIN.test(origin))
      ) {
        callback(null, true);
      } else {
        // Name the origin - "Not allowed by CORS" alone is undebuggable.
        const err: Error & { status?: number } = new Error(
          `Not allowed by CORS: ${origin}`,
        );
        err.status = 403;
        callback(err);
      }
    },
    credentials: true,
  }),
);

// Stripe webhook must receive raw body — register BEFORE express.json()
app.use("/api/v1/payments/webhook", express.raw({ type: "application/json" }));

// allow larger payloads for base64 image uploads
app.use(express.json({ limit: "10mb" }));

// Request Logger. Dev only - in production this is pure noise on every request.
// Tagged by origin because a page refresh produces two very different bursts:
// Next.js server components rendering (ssr) and the browser hydrating (browser).
if (process.env.NODE_ENV !== "production") {
  app.use((req, _res, next) => {
    const source =
      req.headers["sec-fetch-mode"] || req.headers["origin"]
        ? "browser"
        : "ssr";
    console.log(`📨 [${source}] ${req.method} ${req.originalUrl}`);
    next();
  });
}

// Rate Limiter
//
// Redis-backed for the same reason the auth limiters are: on the default
// MemoryStore this budget was per process and reset on every restart. Falls
// back to memory when Redis is unavailable - see utils/rate-limit-store.
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 1000,
  store: createRateLimitStore("global:ip"),
});

if (!isDev) app.use(limiter);

app.use(helmet());
app.disable("x-powered-by");

// Initialize setup
setup();

// Sign-in is Better Auth's, reached at /api/auth/* (web) and /api/v1/auth/*
// (mobile's base URL). The credential endpoints keep the limits the custom
// /auth/login, /register and OTP routes had - per IP and per account - so they
// sit in front of the handler; express.json() above has already parsed the
// email they key on. See docs/BETTER-AUTH-CONSOLIDATION.md.
const both = (path: string) => [`/api/auth${path}`, `/api/v1/auth${path}`];
app.post(both("/sign-in/email"), loginRateLimit);
app.post(both("/sign-up/email"), registerRateLimit);
app.post(
  both("/email-otp/send-verification-otp"),
  verificationOtpSendRateLimit,
);
app.post(
  [
    ...both("/email-otp/request-password-reset"),
    ...both("/forget-password/email-otp"),
  ],
  resetOtpSendRateLimit,
);
app.post(
  [
    ...both("/email-otp/verify-email"),
    ...both("/email-otp/reset-password"),
    ...both("/email-otp/check-verification-otp"),
  ],
  otpVerifyRateLimit,
);

// Google and Facebook sign-in for the mobile app, in the phone's browser
// (api#766). Before Better Auth's catch-all, which would answer these paths.
app.use(
  ["/api/auth/mobile-social", "/api/v1/auth/mobile-social"],
  mobileSocialRouter,
);

app.all("/api/auth/*", toNodeHandler(auth));

// Everything under /api/v1/auth is Better Auth's except the realtime socket
// ticket, which is ours and lives on the main router.
app.all("/api/v1/auth/*", (req, res, next) => {
  if (req.path === "/api/v1/auth/socket-ticket") return next();
  req.url = req.url.replace(/^\/api\/v1\/auth/, "/api/auth");
  return toNodeHandler(auth)(req, res);
});
console.log("✅ Better Auth router mounted at /api/auth and /api/v1/auth");

app.use("/api", router);
console.log("✅ Main router mounted");

// 404 Handler for /api
app.use("/api", (req, res) => {
  console.warn(`🕵️ 404 NOT FOUND: ${req.method} ${req.originalUrl}`);
  res.status(404).json({
    success: false,
    message: `Endpoint ${req.method} ${req.originalUrl} not found`,
  });
});

// Global error handler
app.use(createErrorHandler(isDev));

export default app;
