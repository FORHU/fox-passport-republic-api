/**
 * The currency a booking is charged in: the one of the country where it
 * happens (api#559). Countries are stored as names ("Philippines"), so they
 * are matched by name, case and spacing ignored. A country not listed here is
 * charged in pesos, as every booking was before.
 */
export const DEFAULT_CURRENCY = "PHP";

const COUNTRY_CURRENCY: Record<string, string> = {
  philippines: "PHP",
  "united states": "USD",
  "united states of america": "USD",
  usa: "USD",
  japan: "JPY",
  indonesia: "IDR",
  "united kingdom": "GBP",
  malaysia: "MYR",
  australia: "AUD",
  "hong kong": "HKD",
  singapore: "SGD",
  canada: "CAD",
  "united arab emirates": "AED",
  thailand: "THB",
  "south korea": "KRW",
  korea: "KRW",
  vietnam: "VND",
  taiwan: "TWD",
  china: "CNY",
  india: "INR",
  "new zealand": "NZD",
  switzerland: "CHF",
  france: "EUR",
  germany: "EUR",
  italy: "EUR",
  spain: "EUR",
  netherlands: "EUR",
  ireland: "EUR",
  portugal: "EUR",
  austria: "EUR",
  belgium: "EUR",
  greece: "EUR",
  finland: "EUR",
};

export function currencyForCountry(country: string | null | undefined): string {
  const key = (country ?? "").trim().toLowerCase().replace(/\s+/g, " ");
  return COUNTRY_CURRENCY[key] ?? DEFAULT_CURRENCY;
}

/**
 * Currencies Stripe counts in whole units, not hundredths: 100 JPY is sent as
 * 100, not 10000 (https://docs.stripe.com/currencies#zero-decimal).
 */
const ZERO_DECIMAL = new Set([
  "BIF",
  "CLP",
  "DJF",
  "GNF",
  "JPY",
  "KMF",
  "KRW",
  "MGA",
  "PYG",
  "RWF",
  "UGX",
  "VND",
  "VUV",
  "XAF",
  "XOF",
  "XPF",
]);

const minorUnits = (currency: string) =>
  ZERO_DECIMAL.has(currency.toUpperCase()) ? 1 : 100;

/** How many decimals an amount in [currency] can have. */
export const decimalsOf = (currency: string) =>
  minorUnits(currency) === 1 ? 0 : 2;

/** An amount as Stripe takes it in [currency]. */
export function toStripeAmount(amount: number, currency: string): number {
  return Math.round(amount * minorUnits(currency));
}

/** A Stripe amount in [currency] back as a plain amount. */
export function fromStripeAmount(amount: number, currency: string): number {
  return amount / minorUnits(currency);
}

/** To what [currency] can pay: centavos, or whole yen. */
export const roundTo = (amount: number, currency: string) =>
  fromStripeAmount(toStripeAmount(amount, currency), currency);
