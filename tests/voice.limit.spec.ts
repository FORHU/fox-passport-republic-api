import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { FFMPEG_PATH, FFPROBE_PATH } from "../src/config";
import { convertVoice, VOICE_MAX_SECONDS } from "../src/utils/voice";

const hasFfmpeg =
  spawnSync(FFMPEG_PATH, ["-version"]).status === 0 &&
  spawnSync(FFPROBE_PATH, ["-version"]).status === 0;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "voice-limit-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

/** A silent mono .m4a of `seconds`, as a phone would send it. */
function recording(seconds: number) {
  const file = path.join(dir, `${seconds}.m4a`);
  execFileSync(FFMPEG_PATH, [
    "-y",
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "anullsrc=r=44100:cl=mono",
    "-t",
    String(seconds),
    "-c:a",
    "aac",
    file,
  ]);
  return fs.readFileSync(file);
}

describe("voice note length", () => {
  it("is 30 seconds", () => {
    expect(VOICE_MAX_SECONDS).toBe(30);
  });

  it.skipIf(!hasFfmpeg)("keeps a note just under 30 seconds", async () => {
    const { durationSec } = await convertVoice(recording(29));
    expect(durationSec).toBeGreaterThan(28);
    expect(durationSec).toBeLessThanOrEqual(30);
  });

  it.skipIf(!hasFfmpeg)("refuses a note over 30 seconds", async () => {
    await expect(convertVoice(recording(32))).rejects.toMatchObject({
      code: "VOICE_TOO_LONG",
      message: "Voice messages can be at most 30 seconds.",
    });
  });
});
