import { describe, expect, it, vi } from "vitest";
import {
  assertPrivatePrefixProtected,
  PRIVATE_PROBE_KEY,
} from "../src/utils/private-prefix-check";

const S3 = "https://media.s3.ap-southeast-1.amazonaws.com/" + PRIVATE_PROBE_KEY;
const CDN = "https://cdn.example.com/" + PRIVATE_PROBE_KEY;

const answering = (byUrl: Record<string, number | Error>) =>
  vi.fn(async (url: string | URL | Request) => {
    const answer = byUrl[String(url)];
    if (answer instanceof Error) throw answer;
    return new Response(null, { status: answer });
  }) as unknown as typeof fetch;

describe("assertPrivatePrefixProtected (D10, api#737)", () => {
  it("probes a key the bucket-policy Deny covers (users/*/private/*)", () => {
    expect(PRIVATE_PROBE_KEY).toMatch(/^users\/[^/]+\/private\/[^/]+$/);
  });

  it("passes when S3 and the CDN both refuse the unsigned read", async () => {
    const writeProbe = vi.fn(async () => {});
    const fetchImpl = answering({ [S3]: 403, [CDN]: 403 });

    await expect(
      assertPrivatePrefixProtected({
        writeProbe,
        publicUrls: [S3, CDN],
        fetchImpl,
      }),
    ).resolves.toBeUndefined();
    expect(writeProbe).toHaveBeenCalledOnce();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("fails closed when the CDN serves the document", async () => {
    await expect(
      assertPrivatePrefixProtected({
        writeProbe: async () => {},
        publicUrls: [S3, CDN],
        fetchImpl: answering({ [S3]: 403, [CDN]: 200 }),
      }),
    ).rejects.toThrow(/cdn\.example\.com answered 200.*Refusing/);
  });

  it("fails closed when S3 serves the document without a signature", async () => {
    await expect(
      assertPrivatePrefixProtected({
        writeProbe: async () => {},
        publicUrls: [S3, CDN],
        fetchImpl: answering({ [S3]: 200, [CDN]: 403 }),
      }),
    ).rejects.toThrow(/amazonaws\.com answered 200/);
  });

  it("treats a redirect or a server error as not confirmed", async () => {
    for (const status of [302, 503]) {
      await expect(
        assertPrivatePrefixProtected({
          writeProbe: async () => {},
          publicUrls: [S3],
          fetchImpl: answering({ [S3]: status }),
        }),
      ).rejects.toThrow(new RegExp(`answered ${status}`));
    }
  });

  it("fails closed when an address doesn't answer", async () => {
    await expect(
      assertPrivatePrefixProtected({
        writeProbe: async () => {},
        publicUrls: [S3],
        fetchImpl: answering({ [S3]: new Error("timeout") }),
      }),
    ).rejects.toThrow(/no answer from .*Refusing/);
  });

  it("fails when the probe can't be written, without reading anything", async () => {
    const fetchImpl = answering({ [S3]: 403 });
    await expect(
      assertPrivatePrefixProtected({
        writeProbe: async () => {
          throw new Error("AccessDenied");
        },
        publicUrls: [S3],
        fetchImpl,
      }),
    ).rejects.toThrow("AccessDenied");
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
