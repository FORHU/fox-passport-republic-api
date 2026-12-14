import { AWS_S3_PRIVATE_BUCKET } from "../config";
import { AppError } from "./errors";

export const DOCUMENT_UPLOADS_UNAVAILABLE_MESSAGE =
  "Document uploads are temporarily unavailable. Please try again later.";

/**
 * Identity documents, clearances and other confidential files can only be
 * stored once private storage is configured (api#774). Until then every
 * route that takes one answers 503 before reading or storing anything, so
 * no half-made application or stray file is left behind. The cause goes to
 * the server log only; the person sees a plain message.
 * Returns null when uploads can go ahead.
 */
export function documentUploadsUnavailable(where: string): AppError | null {
  if (AWS_S3_PRIVATE_BUCKET) return null;
  console.warn(
    `[document-uploads] ${where}: refused, private document storage is not configured`,
  );
  return new AppError(
    DOCUMENT_UPLOADS_UNAVAILABLE_MESSAGE,
    503,
    "DOCUMENT_UPLOADS_UNAVAILABLE",
  );
}
