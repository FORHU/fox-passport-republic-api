/** Stripe answered and did nothing, so another try can't do it twice. */
export function isStripeRefusal(e: unknown): boolean {
  const status = (e as { statusCode?: number | null }).statusCode;
  return (
    typeof status === "number" &&
    status >= 400 &&
    status < 500 &&
    ![408, 409, 429].includes(status)
  );
}

/** Refusals that pass by themselves: our balance is short, or our key is wrong. */
export function isPassingRefusal(e: unknown): boolean {
  const { code, statusCode } = e as { code?: string; statusCode?: number };
  return (
    code === "balance_insufficient" ||
    code === "insufficient_funds" ||
    statusCode === 401 ||
    statusCode === 403
  );
}

/** The key was used before with other values: what became of that isn't known. */
export function isIdempotencyMismatch(e: unknown): boolean {
  const { type, rawType } = e as { type?: string; rawType?: string };
  return type === "StripeIdempotencyError" || rawType === "idempotency_error";
}
