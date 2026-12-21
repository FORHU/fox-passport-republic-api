/** Letters and digits only, one space between words, accents dropped. */
const words = (text: string) =>
  text
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

/**
 * Whether `text`, which is or may become public, gives away a Place's street
 * address (api#840): the whole address line, or its first part when that holds
 * a house number ("12 Mabini Street" of "12 Mabini Street, San Jose"). Case,
 * accents, punctuation and spacing don't hide it.
 */
export function revealsAddress(text: string, addressLine: string): boolean {
  const said = ` ${words(text)} `;
  const first = addressLine.split(",")[0];
  const parts = [addressLine, /\p{N}/u.test(first) ? first : ""].map(words);
  // A bare number ("12") is no address by itself.
  return parts.some(
    (part) => /\p{L}/u.test(part) && said.includes(` ${part} `),
  );
}
