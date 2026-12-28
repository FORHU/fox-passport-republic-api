import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { FFMPEG_PATH, FFPROBE_PATH } from "../config";
import { AppError } from "./errors";
import { exec, limiter } from "./video";

/**
 * Voice messages (api#645). Browsers and phones record in different formats,
 * so each clip is re-encoded to mono AAC in an .m4a, which all of them play.
 */

/** The longest voice note in a chat or a comment; a hello has its own. */
export const VOICE_MAX_SECONDS = 30;
export const VOICE_MAX_BYTES = 5 * 1024 * 1024;
const TOLERANCE_SEC = 0.5;

/**
 * Stored voice notes are mono AAC at 24 kbit/s, about 3 KB a second: half
 * of the 48 kbit/s used before, to cut S3 storage and CloudFront transfer.
 * The sample rate drops with it, to 24 kHz: speech sits well under its
 * 12 kHz ceiling, and the encoder then spends its bits where the voice is.
 * Notes saved before this keep their old encoding.
 */
export const VOICE_BITRATE_KBPS = 24;
export const VOICE_SAMPLE_RATE = 24_000;

const unreadable = () =>
  new AppError(
    "We couldn't read that recording. Try again.",
    400,
    "VOICE_UNREADABLE",
  );

/**
 * MP4/M4A, WebM or Ogg, from the first bytes. ffmpeg is never handed anything
 * else: some of the formats it reads (playlists) point at other files.
 */
export function isRecording(buffer: Buffer) {
  return (
    buffer.subarray(4, 8).toString("latin1") === "ftyp" ||
    buffer.subarray(0, 4).toString("hex") === "1a45dfa3" ||
    buffer.subarray(0, 4).toString("latin1") === "OggS"
  );
}

export async function convertVoice(input: Buffer) {
  if (!isRecording(input)) throw unreadable();
  return limiter.run(async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "fox-voice-"));
    try {
      const source = path.join(dir, "source");
      const output = path.join(dir, "out.m4a");
      await fs.writeFile(source, input);
      let durationSec: number;
      try {
        await exec(
          FFMPEG_PATH,
          [
            "-y",
            "-v",
            "error",
            "-i",
            source,
            // Just past the limit, so a longer clip is seen and refused.
            "-t",
            String(VOICE_MAX_SECONDS + 1),
            "-vn",
            "-map",
            "0:a:0",
            "-c:a",
            "aac",
            "-b:a",
            `${VOICE_BITRATE_KBPS}k`,
            "-ac",
            "1",
            "-ar",
            String(VOICE_SAMPLE_RATE),
            "-movflags",
            "+faststart",
            output,
          ],
          60_000,
        );
        // Measured after encoding: a browser's WebM often names no length.
        const { stdout } = await exec(
          FFPROBE_PATH,
          [
            "-v",
            "error",
            "-show_entries",
            "format=duration",
            "-of",
            "csv=p=0",
            output,
          ],
          30_000,
        );
        durationSec = Number(stdout.trim());
      } catch (e) {
        console.error("[voice] encode failed:", (e as Error).message);
        throw unreadable();
      }
      if (!(durationSec > 0)) throw unreadable();
      if (durationSec > VOICE_MAX_SECONDS + TOLERANCE_SEC) {
        throw new AppError(
          `Voice messages can be at most ${VOICE_MAX_SECONDS} seconds.`,
          400,
          "VOICE_TOO_LONG",
        );
      }
      return { audio: await fs.readFile(output), durationSec };
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
}
