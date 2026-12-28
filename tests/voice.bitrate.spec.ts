import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { FFMPEG_PATH, FFPROBE_PATH } from "../src/config";
import {
  convertVoice,
  VOICE_BITRATE_KBPS,
  VOICE_SAMPLE_RATE,
} from "../src/utils/voice";

const hasFfmpeg =
  spawnSync(FFMPEG_PATH, ["-version"]).status === 0 &&
  spawnSync(FFPROBE_PATH, ["-version"]).status === 0;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "voice-bitrate-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

/** A 20-second stereo tone with some noise, as a phone at 64 kbit/s sends. */
function recording() {
  const file = path.join(dir, "source.m4a");
  execFileSync(FFMPEG_PATH, [
    "-y",
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=220:sample_rate=44100:duration=20",
    "-f",
    "lavfi",
    "-i",
    "anoisesrc=sample_rate=44100:duration=20:amplitude=0.05",
    "-filter_complex",
    "amix=inputs=2,aformat=channel_layouts=stereo",
    "-c:a",
    "aac",
    "-b:a",
    "64k",
    file,
  ]);
  return fs.readFileSync(file);
}

function probe(audio: Buffer) {
  const file = path.join(dir, "out.m4a");
  fs.writeFileSync(file, audio);
  const out = execFileSync(FFPROBE_PATH, [
    "-v",
    "error",
    "-select_streams",
    "a:0",
    "-show_entries",
    "stream=codec_name,channels,sample_rate",
    "-of",
    "json",
    file,
  ]).toString();
  return JSON.parse(out).streams[0] as {
    codec_name: string;
    channels: number;
    sample_rate: string;
  };
}

describe("voice note encoding", () => {
  it("is 24 kbit/s at 24 kHz", () => {
    expect(VOICE_BITRATE_KBPS).toBe(24);
    expect(VOICE_SAMPLE_RATE).toBe(24_000);
  });

  it.skipIf(!hasFfmpeg)(
    "stores mono AAC at 24 kHz, about 3 KB a second",
    async () => {
      const { audio, durationSec } = await convertVoice(recording());
      expect(durationSec).toBeGreaterThan(19.5);
      expect(durationSec).toBeLessThan(20.5);
      expect(probe(audio)).toEqual({
        codec_name: "aac",
        channels: 1,
        sample_rate: "24000",
      });
      // 24 kbit/s is 3 KB a second; the container adds a little.
      const perSecond = audio.length / durationSec;
      expect(perSecond).toBeGreaterThan(2_000);
      expect(perSecond).toBeLessThan(3_600);
    },
    30_000,
  );
});
