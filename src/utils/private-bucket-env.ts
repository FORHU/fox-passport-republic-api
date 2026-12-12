export interface PrivateBucketEnvOptions {
  /** Production fails at startup when the dedicated bucket is missing. */
  isDev: boolean;
  /**
   * Lets a server in production mode start without the bucket. Set only by
   * the dev deploy while no private bucket exists (api#737); confidential
   * operations still fail closed through requirePrivateBucket.
   */
  allowMissing?: boolean;
}

/**
 * Confidential uploads must never use the public media bucket. Production
 * fails at startup when the dedicated bucket is missing. Development may
 * leave it unset so unrelated app features work, but private operations fail
 * closed until a bucket is configured.
 */
export function readPrivateBucketEnv(
  value: string | undefined,
  mediaBucket: string | undefined,
  { isDev, allowMissing = false }: PrivateBucketEnvOptions,
): string {
  const privateBucket = value?.trim() ?? "";
  const publicBucket = mediaBucket?.trim() ?? "";

  if (!isDev && !allowMissing && !privateBucket) {
    throw new Error(
      "AWS_S3_PRIVATE_BUCKET is not set. Refusing to start in production.",
    );
  }
  if (privateBucket && privateBucket === publicBucket) {
    throw new Error(
      "AWS_S3_PRIVATE_BUCKET must be separate from AWS_S3_BUCKET. " +
        "Refusing to expose confidential documents.",
    );
  }

  return privateBucket;
}

/** Private operations fail closed in development when no bucket is configured. */
export function requirePrivateBucket(value: string | undefined): string {
  const privateBucket = value?.trim() ?? "";
  if (!privateBucket) {
    throw new Error(
      "AWS_S3_PRIVATE_BUCKET is not set. Refusing to handle confidential documents.",
    );
  }
  return privateBucket;
}
