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
