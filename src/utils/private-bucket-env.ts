export interface PrivateBucketEnvOptions {
  /** Local development keeps its existing public-media fallback. */
  isDev: boolean;
}

/**
 * Production must not accept identity documents without a dedicated private
 * bucket, or when that setting aliases the public media bucket. Development
 * may omit the value and retain its existing fallback behavior.
 */
export function readPrivateBucketEnv(
  value: string | undefined,
  mediaBucket: string | undefined,
  { isDev }: PrivateBucketEnvOptions,
): string {
  const privateBucket = value?.trim() ?? "";
  const publicBucket = mediaBucket?.trim() ?? "";

  if (!isDev && !privateBucket) {
    throw new Error(
      "AWS_S3_PRIVATE_BUCKET is not set. Refusing to start in production.",
    );
  }
  if (!isDev && privateBucket === publicBucket) {
    throw new Error(
      "AWS_S3_PRIVATE_BUCKET must be separate from AWS_S3_BUCKET. " +
        "Refusing to start in production.",
    );
  }

  return privateBucket;
}
