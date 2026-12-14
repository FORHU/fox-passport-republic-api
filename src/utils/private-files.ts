import { AWS_S3_PRIVATE_BUCKET } from "../config";
import { AppError, conflict } from "./errors";
import { getPrivateObjectUrl } from "./s3";

export type PrivateDocumentLinkAudit = (
  fileId: string,
  fileType: string,
) => Promise<void>;

/**
 * Fills in a short-lived link for every private File record in a response.
 *
 * Private documents are stored with an empty `url` and a `storageKey` (see
 * File in platform.prisma). Walks plain objects and arrays — whatever Prisma
 * returned — and for each record with `isPrivate: true` swaps in a presigned
 * link that expires in minutes, dropping the key itself from the output.
 *
 * Call it only on responses for someone allowed to see those documents (an
 * admin reviewing an application): the links work for whoever holds them.
 * Public files pass through untouched. A document whose link can't be made
 * comes back with an empty `url` and `unavailable: true`.
 */
export async function signPrivateFiles<T>(
  value: T,
  auditLinkIssued: PrivateDocumentLinkAudit,
): Promise<T> {
  const pending: Promise<void>[] = [];
  const seen = new WeakSet<object>();

  const visit = (node: unknown) => {
    if (!node || typeof node !== "object" || node instanceof Date) return;
    if (seen.has(node)) return;
    seen.add(node);

    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    const record = node as Record<string, unknown>;
    if (record.isPrivate === true && typeof record.storageKey === "string") {
      if (typeof record.id !== "string" || !record.id) {
        throw new Error(
          "Cannot issue a private document link without a file ID",
        );
      }
      const key = record.storageKey;
      const fileId = record.id;
      const fileType =
        typeof record.type === "string" ? record.type : "unknown";
      delete record.storageKey;
      pending.push(
        getPrivateObjectUrl(key).then(
          async (url) => {
            record.url = url;
            await auditLinkIssued(fileId, fileType);
          },
          (err: unknown) => {
            // No link could be made (no private storage configured, api#773):
            // the record says so instead of failing the whole response. No
            // link was issued, so nothing is audited; the cause stays in the
            // server log.
            record.url = "";
            record.unavailable = true;
            console.error(
              "[private-files] Document link unavailable:",
              (err as Error)?.message,
            );
          },
        ),
      );
      return;
    }
    Object.values(record).forEach(visit);
  };

  visit(value);
  await Promise.all(pending);
  return value;
}

/**
 * Refusal for approving an application while its documents can't be opened
 * (no private storage configured, api#773). An admin must not approve what
 * they could not check; rejecting or asking for changes stays possible.
 * Returns null when documents can be opened.
 */
export function documentsUnavailableForApproval(): AppError | null {
  if (AWS_S3_PRIVATE_BUCKET) return null;
  return conflict(
    "Documents can't be opened right now, so this application can't be approved. You can still reject it or ask for changes.",
    "DOCUMENTS_UNAVAILABLE",
  );
}
