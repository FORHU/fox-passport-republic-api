import { AppError } from "./errors";

/**
 * Private ID upload and signed-link access stay disabled until the operator
 * has verified the bucket policy and CDN deny for the private prefix.
 * The flag is intentionally opt-in; existing objects still need AWS-side
 * remediation and are not made private by this API check.
 */
export function assertPrivateDocumentsAccessVerified(): void {
  if (process.env.PRIVATE_DOCUMENTS_ACCESS_VERIFIED === "true") return;
  throw new AppError(
    "Private document access is unavailable until storage protections are verified.",
    503,
    "PRIVATE_DOCUMENTS_UNAVAILABLE",
  );
}
