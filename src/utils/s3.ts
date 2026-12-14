import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  DeleteObjectCommand,
  HeadBucketCommand,
  CreateBucketCommand,
  PutBucketPolicyCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import {
  AWS_ACCESS_KEY,
  AWS_SECRET_ACCESS_KEY,
  AWS_REGION,
  AWS_S3_BUCKET,
  AWS_S3_PRIVATE_BUCKET,
  CLOUD_FRONT_DOMAIN,
  S3_CDN_URL,
  S3_ENDPOINT,
  S3_FORCE_PATH_STYLE,
  AWS_S3_VIDEO_BUCKET,
  AWS_VIDEO_REGION,
  AWS_VIDEO_ACCESS_KEY,
  AWS_VIDEO_SECRET_ACCESS_KEY,
  VIDEO_CDN_URL,
} from "../config";
import { requirePrivateBucket } from "./private-bucket-env";
import {
  assertPrivatePrefixProtected,
  PRIVATE_PROBE_KEY,
} from "./private-prefix-check";

// Static keys only when both are set (local MinIO, or running off AWS). On an
// AWS host none are configured: the instance role grants S3 and the SDK's
// default provider chain resolves it. Passing an empty credentials object
// would skip that chain and fail every upload with "Resolved credential
// object is not valid" — see .github/workflows/deploy-dev.yml.
const staticCredentials =
  AWS_ACCESS_KEY && AWS_SECRET_ACCESS_KEY
    ? { accessKeyId: AWS_ACCESS_KEY, secretAccessKey: AWS_SECRET_ACCESS_KEY }
    : undefined;

if (!staticCredentials && (AWS_ACCESS_KEY || AWS_SECRET_ACCESS_KEY)) {
  console.warn(
    "[s3] Only one of AWS_ACCESS_KEY / AWS_SECRET_ACCESS_KEY is set — ignoring " +
      "it and using the default AWS credential chain. Set both or neither.",
  );
}

export const s3ClientConfig = {
  region: AWS_REGION,
  ...(staticCredentials && { credentials: staticCredentials }),
  ...(S3_ENDPOINT && { endpoint: S3_ENDPOINT }),
  ...(S3_FORCE_PATH_STYLE && { forcePathStyle: true }),
};

const s3Client = new S3Client(s3ClientConfig);

// The public CDN in front of the media bucket. S3_CDN_URL is what deployed
// environments set; CLOUD_FRONT_DOMAIN is the older name, still honoured.
const CDN_URL = S3_CDN_URL || CLOUD_FRONT_DOMAIN;

// ULTIMATE CHECKSUM KILLER:
// This middleware runs just before signing and removes the Checksum property
// that the AWS SDK v3 often injects automatically.
s3Client.middlewareStack.add(
  (next) => (args) => {
    const input = args.input as { ChecksumAlgorithm?: unknown } | undefined;
    if (input) {
      delete input.ChecksumAlgorithm;
    }
    return next(args);
  },
  {
    step: "initialize",
    name: "removeChecksumMiddleware",
  },
);

let mediaBucketReady: Promise<void> | null = null;

/**
 * Local MinIO only: create the media bucket on first use, readable without a
 * signature as the CDN serves it in deployed environments (the stored links
 * are direct, see getGetObjectPresignedUrl). Without it a fresh setup, or a
 * new AWS_S3_BUCKET name, failed every image upload with NoSuchBucket
 * (api#443). An existing bucket is left as it is; real AWS buckets are
 * provisioned by infrastructure, never from here.
 */
function ensureMediaBucket(): Promise<void> {
  if (!S3_ENDPOINT || !AWS_S3_BUCKET) return Promise.resolve();
  mediaBucketReady ??= (async () => {
    try {
      await s3Client.send(new HeadBucketCommand({ Bucket: AWS_S3_BUCKET }));
      return;
    } catch {
      // Missing: create it below.
    }
    await s3Client.send(new CreateBucketCommand({ Bucket: AWS_S3_BUCKET }));
    await s3Client.send(
      new PutBucketPolicyCommand({
        Bucket: AWS_S3_BUCKET,
        Policy: JSON.stringify({
          Version: "2012-10-17",
          Statement: [
            {
              Effect: "Allow",
              Principal: { AWS: ["*"] },
              Action: ["s3:GetObject"],
              Resource: [`arn:aws:s3:::${AWS_S3_BUCKET}/*`],
            },
          ],
        }),
      }),
    );
  })().catch((err) => {
    mediaBucketReady = null; // retry on the next upload
    throw err;
  });
  return mediaBucketReady;
}

/**
 * Generates a presigned URL for direct S3 upload.
 *
 * The declared type and size are part of the signature, so S3 refuses a PUT
 * of anything else (a browser sends both headers for a File body on its own).
 * What the bytes actually are is checked after the upload — verifyUpload.
 */
export async function getPutObjectPresignedUrl(params: {
  key: string;
  contentType: string;
  contentLength: number;
}) {
  const { key, contentType, contentLength } = params;
  await ensureMediaBucket();

  const command = new PutObjectCommand({
    Bucket: AWS_S3_BUCKET,
    Key: key,
    ContentType: contentType,
    ContentLength: contentLength,
    // Explicitly set to undefined to prevent SDK injection
    ChecksumAlgorithm: undefined,
  });

  const url = await getSignedUrl(s3Client, command, {
    expiresIn: 3600,
    signableHeaders: new Set(["host", "content-type", "content-length"]),
  });

  return url;
}

/** Size and stored Content-Type of an uploaded object in the media bucket. */
export async function headObject(key: string) {
  const res = await s3Client.send(
    new HeadObjectCommand({ Bucket: AWS_S3_BUCKET, Key: key }),
  );
  return { size: res.ContentLength ?? 0, contentType: res.ContentType ?? "" };
}

/** The first `bytes` of an object — enough to read its file signature. */
export async function readObjectHead(key: string, bytes = 4096) {
  const res = await s3Client.send(
    new GetObjectCommand({
      Bucket: AWS_S3_BUCKET,
      Key: key,
      Range: `bytes=0-${bytes - 1}`,
    }),
  );
  const body = res.Body as { transformToByteArray?: () => Promise<Uint8Array> };
  return Buffer.from((await body?.transformToByteArray?.()) ?? []);
}

export async function deleteObject(key: string) {
  await s3Client.send(
    new DeleteObjectCommand({ Bucket: AWS_S3_BUCKET, Key: key }),
  );
}

export async function uploadToS3(params: {
  key: string;
  body: Buffer;
  contentType: string;
}) {
  const { key, body, contentType } = params;
  await ensureMediaBucket();
  const command = new PutObjectCommand({
    Bucket: AWS_S3_BUCKET,
    Key: key,
    Body: body,
    ContentType: contentType,
  });
  await s3Client.send(command);
  return key;
}

export async function getGetObjectPresignedUrl(params: { key: string }) {
  const { key } = params;
  if (CDN_URL) {
    const normalizedDomain = CDN_URL.replace(/\/+$/, "");
    const normalizedKey = key.replace(/^\/+/, "");
    return `${normalizedDomain}/${normalizedKey}`;
  }
  // Local/dev against MinIO: this URL gets persisted permanently (into
  // Post.mediaUrls, Message.attachmentUrls) rather than re-signed on every
  // read, so a presigned link (1hr expiry) silently goes dead well before
  // anyone looks at it again. The local bucket is set to public-read for
  // exactly this reason — build a stable direct URL instead, which never
  // expires and needs no signature.
  if (S3_ENDPOINT) {
    const normalizedEndpoint = S3_ENDPOINT.replace(/\/+$/, "");
    const normalizedKey = key.replace(/^\/+/, "");
    return S3_FORCE_PATH_STYLE
      ? `${normalizedEndpoint}/${AWS_S3_BUCKET}/${normalizedKey}`
      : `${normalizedEndpoint}/${normalizedKey}`;
  }
  const command = new GetObjectCommand({
    Bucket: AWS_S3_BUCKET,
    Key: key,
  });
  const url = await getSignedUrl(s3Client, command, { expiresIn: 3600 });
  return url;
}

// --- Videos ------------------------------------------------------------------
//
// Videos go to real AWS S3 and nowhere else. The media client above may point
// at local MinIO (S3_ENDPOINT), so videos get a client of their own that never
// reads S3_ENDPOINT or S3_FORCE_PATH_STYLE: a video can not end up in MinIO.

/** The bucket videos are stored in, or undefined when none is configured. */
export const VIDEO_BUCKET =
  AWS_S3_VIDEO_BUCKET || (S3_ENDPOINT ? undefined : AWS_S3_BUCKET) || undefined;

export const isVideoStorageConfigured = () => Boolean(VIDEO_BUCKET);

const videoRegion = AWS_VIDEO_REGION || AWS_REGION;

// Dedicated keys when both are set. Otherwise the media keys, but only when
// they are for AWS: against MinIO they are MinIO's, so the SDK's default
// credential chain (an AWS profile, or the host's role) is used instead.
const videoCredentials =
  AWS_VIDEO_ACCESS_KEY && AWS_VIDEO_SECRET_ACCESS_KEY
    ? {
        accessKeyId: AWS_VIDEO_ACCESS_KEY,
        secretAccessKey: AWS_VIDEO_SECRET_ACCESS_KEY,
      }
    : S3_ENDPOINT
      ? undefined
      : staticCredentials;

export const videoClientConfig = {
  region: videoRegion,
  ...(videoCredentials && { credentials: videoCredentials }),
};

const videoClient = new S3Client(videoClientConfig);

/** The public address of a stored video: the CDN's, else the bucket's own. */
export function getVideoUrl(key: string): string {
  const normalizedKey = key.replace(/^\/+/, "");
  if (VIDEO_CDN_URL) {
    return `${VIDEO_CDN_URL.replace(/\/+$/, "")}/${normalizedKey}`;
  }
  return `https://${VIDEO_BUCKET}.s3.${videoRegion}.amazonaws.com/${normalizedKey}`;
}

// A video's key is a fresh random name and its bytes never change, so a CDN or
// a phone may keep it for a year without asking again. That is most of the
// bandwidth saved when the same clip is watched many times.
const VIDEO_CACHE_CONTROL = "public, max-age=31536000, immutable";

export async function uploadVideoToS3(params: {
  key: string;
  body: Buffer;
  contentType: string;
}) {
  if (!VIDEO_BUCKET) throw new Error("No video bucket is configured");
  await videoClient.send(
    new PutObjectCommand({
      Bucket: VIDEO_BUCKET,
      Key: params.key,
      Body: params.body,
      ContentType: params.contentType,
      CacheControl: VIDEO_CACHE_CONTROL,
    }),
  );
  return params.key;
}

/**
 * The key of a video this API stored, from its saved link: the CDN's address or
 * the bucket's own (older posts kept bucket links, see getVideoUrl). Null for
 * any other host, so a link someone typed into a post is never fetched.
 */
export function videoKeyFromUrl(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const origins = [
    VIDEO_CDN_URL?.replace(/\/+$/, ""),
    VIDEO_BUCKET
      ? `https://${VIDEO_BUCKET}.s3.${videoRegion}.amazonaws.com`
      : undefined,
  ].filter((o): o is string => Boolean(o));

  for (const origin of origins) {
    let base: URL;
    try {
      base = new URL(origin);
    } catch {
      continue;
    }
    const prefix = base.pathname.replace(/\/+$/, "");
    if (
      parsed.origin === base.origin &&
      parsed.pathname.startsWith(`${prefix}/`)
    ) {
      let key: string;
      try {
        key = decodeURIComponent(parsed.pathname.slice(prefix.length + 1));
      } catch {
        return null; // a malformed %-escape is no link this API wrote
      }
      return key && !key.includes("..") ? key : null;
    }
  }
  return null;
}

/** A stored video's bytes, or null when the bucket has no such object. */
export async function getVideoObject(
  key: string,
): Promise<{ body: Buffer; contentType: string } | null> {
  if (!VIDEO_BUCKET) throw new Error("No video bucket is configured");
  try {
    const res = await videoClient.send(
      new GetObjectCommand({ Bucket: VIDEO_BUCKET, Key: key }),
    );
    if (!res.Body) return null;
    const bytes = await res.Body.transformToByteArray();
    return {
      body: Buffer.from(bytes),
      contentType: res.ContentType || "video/mp4",
    };
  } catch (err) {
    const name = (err as { name?: string })?.name;
    if (name === "NoSuchKey" || name === "NotFound") return null;
    throw err;
  }
}

// --- Private documents -------------------------------------------------------
//
// Government IDs, clearances and proof of funds never get a stable public URL:
// they are stored under users/<id>/private/ and read only through presigned
// links that expire in minutes, minted per request for whoever is allowed to
// see them. The bucket is either a dedicated one (no public access, no CDN)
// or, by owner decision D10 (api#737), the media bucket itself, whose policy
// must deny unsigned reads of that prefix: ensurePrivatePrefixProtected
// checks that before any document is stored or linked.

const getPrivateBucket = () => requirePrivateBucket(AWS_S3_PRIVATE_BUCKET);

const privateSharesMediaBucket = () =>
  Boolean(AWS_S3_BUCKET) && getPrivateBucket() === AWS_S3_BUCKET.trim();

if (!AWS_S3_PRIVATE_BUCKET) {
  console.warn(
    "[s3] AWS_S3_PRIVATE_BUCKET is not set — confidential document operations " +
      "will fail closed until a bucket is configured.",
  );
} else if (AWS_S3_PRIVATE_BUCKET === AWS_S3_BUCKET?.trim()) {
  console.warn(
    "[s3] Identity documents share the media bucket: they are handled only " +
      "while users/*/private/* refuses unsigned reads (checked on first use).",
  );
}

/** The unsigned addresses an object in the media bucket can be read from. */
function publicMediaUrls(key: string): string[] {
  const urls: string[] = [];
  if (S3_ENDPOINT) {
    const base = S3_ENDPOINT.replace(/\/+$/, "");
    urls.push(
      S3_FORCE_PATH_STYLE
        ? `${base}/${AWS_S3_BUCKET}/${key}`
        : `${base}/${key}`,
    );
  } else {
    urls.push(`https://${AWS_S3_BUCKET}.s3.${AWS_REGION}.amazonaws.com/${key}`);
  }
  if (CDN_URL) urls.push(`${CDN_URL.replace(/\/+$/, "")}/${key}`);
  return urls;
}

let privatePrefixChecked: Promise<void> | null = null;

/**
 * Shared media bucket only: confirms, once per process, that the private
 * prefix refuses unsigned reads over S3 and the CDN. Not confirmed means every
 * confidential operation fails closed, and the next one checks again.
 */
function ensurePrivatePrefixProtected(): Promise<void> {
  if (!privateSharesMediaBucket()) return Promise.resolve();
  privatePrefixChecked ??= assertPrivatePrefixProtected({
    writeProbe: async () => {
      await s3Client.send(
        new PutObjectCommand({
          Bucket: AWS_S3_BUCKET,
          Key: PRIVATE_PROBE_KEY,
          Body: "private",
          ContentType: "text/plain",
        }),
      );
    },
    publicUrls: publicMediaUrls(PRIVATE_PROBE_KEY),
  }).catch((err: Error) => {
    privatePrefixChecked = null;
    // The detail (which address answered what) stays in the server log.
    console.error("[s3]", err.message);
    throw new Error(
      "Confidential document storage is not confirmed private. Refusing to handle confidential documents.",
    );
  });
  return privatePrefixChecked;
}

/** How long a link to a private document works. */
export const PRIVATE_LINK_TTL_SECONDS = 5 * 60;

let privateBucketReady: Promise<void> | null = null;

/**
 * Local MinIO only: create the private bucket on first use, so a dev setup
 * needs nothing beyond the env var. A new MinIO bucket has no anonymous
 * policy, so it is private by default. Real AWS buckets are provisioned by
 * infrastructure, never from here.
 */
function ensurePrivateBucket(): Promise<void> {
  const privateBucket = getPrivateBucket();
  if (!S3_ENDPOINT) return Promise.resolve();
  privateBucketReady ??= (async () => {
    try {
      await s3Client.send(new HeadBucketCommand({ Bucket: privateBucket }));
    } catch {
      await s3Client.send(new CreateBucketCommand({ Bucket: privateBucket }));
    }
  })().catch((err) => {
    privateBucketReady = null; // retry on the next upload
    throw err;
  });
  return privateBucketReady;
}

export async function uploadPrivateToS3(params: {
  key: string;
  body: Buffer;
  contentType: string;
}) {
  const privateBucket = getPrivateBucket();
  await ensurePrivateBucket();
  await ensurePrivatePrefixProtected();
  await s3Client.send(
    new PutObjectCommand({
      Bucket: privateBucket,
      Key: params.key,
      Body: params.body,
      ContentType: params.contentType,
    }),
  );
  return params.key;
}

/** A link to a private document that stops working after a few minutes. */
export async function getPrivateObjectUrl(key: string): Promise<string> {
  const privateBucket = getPrivateBucket();
  await ensurePrivatePrefixProtected();
  return getSignedUrl(
    s3Client,
    new GetObjectCommand({ Bucket: privateBucket, Key: key }),
    { expiresIn: PRIVATE_LINK_TTL_SECONDS },
  );
}
