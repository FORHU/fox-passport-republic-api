import { type RequestHandler } from "express";
import multer from "multer";
import { VOICE_MAX_BYTES } from "../utils/voice";
import { MULTER_FIELD_ARRAY_INDEX_LIMIT, safeMulter } from "./safeMulter";

const recording = safeMulter({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: VOICE_MAX_BYTES,
    files: 1,
    fieldArrayIndexLimit: MULTER_FIELD_ARRAY_INDEX_LIMIT,
  },
}).single("file");

/** One recording in "file"; over the size limit answers 400, not a server error. */
export const voiceUpload: RequestHandler = (req, res, next) =>
  recording(req, res, (e: unknown) =>
    e
      ? res.status(400).json({
          success: false,
          message: "That recording is too large.",
          code: "VOICE_TOO_LARGE",
        })
      : next(),
  );
