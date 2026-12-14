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
 * Where confidential documents are stored. Production fails at startup when
 * it is unset. Development may leave it unset so unrelated app features work,
 * but private operations fail closed until a bucket is configured.
 *
 * It may name the public media bucket (owner decision D10, api#737): the
 * documents then live under users/<id>/private/, and src/utils/s3.ts refuses
 * to store or link any of them until it has confirmed that prefix rejects
 * unsigned reads (src/utils/private-prefix-check.ts). That check replaces the
 * former refusal of the media bucket.
 */
export function readPrivateBucketEnv(
  value: string | undefined,
  { isDev, allowMissing = false }: PrivateBucketEnvOptions,
): string {
  const privateBucket = value?.trim() ?? "";

  if (!isDev && !allowMissing && !privateBucket) {
    throw new Error(
      "AWS_S3_PRIVATE_BUCKET is not set. Refusing to start in production.",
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
