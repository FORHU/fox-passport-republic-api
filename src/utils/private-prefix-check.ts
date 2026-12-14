/**
 * Identity documents may share the public media bucket, under
 * `users/<id>/private/`, only while that prefix refuses anonymous reads (the
 * bucket-policy Deny of api#737, owner decision D10).
 *
 * This replaces the old "the private bucket must be a separate bucket"
 * refusal with a check of the real configuration: a probe object is written
 * under the prefix with the API's own credentials, then fetched without a
 * signature from every public address the bucket has (S3 and the CDN). Only a
 * 4xx answer counts as protected. A 2xx or 3xx (readable), a 5xx or no answer
 * at all means protection is not confirmed, and the caller fails closed.
 */
export const PRIVATE_PROBE_KEY = "users/_storage-check/private/probe.txt";

export async function assertPrivatePrefixProtected(options: {
  writeProbe: () => Promise<void>;
  publicUrls: string[];
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<void> {
  const {
    writeProbe,
    publicUrls,
    fetchImpl = fetch,
    timeoutMs = 5000,
  } = options;

  await writeProbe();

  for (const url of publicUrls) {
    const host = new URL(url).host;
    let status: number;
    try {
      const res = await fetchImpl(url, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
      status = res.status;
    } catch {
      throw new Error(
        `Could not confirm identity documents are private: no answer from ${host}. ` +
          "Refusing to handle confidential documents.",
      );
    }
    if (status < 400 || status >= 500) {
      throw new Error(
        `Identity documents in the shared bucket are not confirmed private: ${host} answered ${status} ` +
          "to an unsigned read. Refusing to handle confidential documents.",
      );
    }
  }
}
