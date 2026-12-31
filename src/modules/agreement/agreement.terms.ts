import { Prisma } from "@prisma/client";

export const TERM_TYPES = [
  "percentage",
  "money",
  "integer",
  "date",
  "text",
] as const;

/** One commercial term an agreement on this template version can carry. */
export interface TermDefinition {
  key: string;
  label: string;
  type: (typeof TERM_TYPES)[number];
  required: boolean;
  /** For a date: the key of the date it must come after. */
  after?: string;
}

/** Money and percentages are decimal strings ("12.50"), never floats. */
export type Terms = Record<string, string | number>;

const MAX_TEXT = 2000;

/** What is wrong with a definition beyond its shape, or an empty list. */
export function definitionProblems(definition: TermDefinition[]): string[] {
  const dates = new Set(
    definition.filter((d) => d.type === "date").map((d) => d.key),
  );
  return definition
    .filter(
      (d) =>
        d.after !== undefined &&
        (d.type !== "date" || !dates.has(d.after) || d.after === d.key),
    )
    .map((d) => `${d.label}: "after" must name another date term`);
}

const isCalendarDate = (value: string) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
};

/** The value as it is stored, or the reason it is refused. */
function readTerm(
  { type }: TermDefinition,
  value: unknown,
): { value: string | number } | { problem: string } {
  switch (type) {
    case "percentage":
      return typeof value === "string" &&
        /^\d{1,3}(\.\d{1,2})?$/.test(value) &&
        new Prisma.Decimal(value).lte(100)
        ? { value: new Prisma.Decimal(value).toFixed(2) }
        : { problem: 'must be a percentage from 0 to 100, as text ("12.50")' };
    case "money":
      return typeof value === "string" && /^\d{1,10}(\.\d{1,2})?$/.test(value)
        ? { value: new Prisma.Decimal(value).toFixed(2) }
        : { problem: 'must be an amount, as text ("1500.00")' };
    case "integer":
      return typeof value === "number" &&
        Number.isSafeInteger(value) &&
        value >= 0
        ? { value }
        : { problem: "must be a whole number, 0 or more" };
    case "date":
      return typeof value === "string" && isCalendarDate(value)
        ? { value }
        : { problem: "must be a date (YYYY-MM-DD)" };
    case "text": {
      const text = typeof value === "string" ? value.trim() : "";
      return text && text.length <= MAX_TEXT
        ? { value: text }
        : { problem: `must be text of 1 to ${MAX_TEXT} characters` };
    }
  }
}

/**
 * Checks one person's terms against the version's definition. Every problem is
 * reported, not only the first. An unknown key is refused: it would be signed
 * without the text ever mentioning it.
 */
export function checkTerms(
  definition: TermDefinition[],
  input: Record<string, unknown>,
): { terms: Terms; problems: string[] } {
  const terms: Terms = {};
  const problems: string[] = [];
  const known = new Set(definition.map((d) => d.key));
  // A Map, so a key like "constructor" is never read off the prototype.
  const given = new Map(Object.entries(input));
  for (const key of given.keys()) {
    if (!known.has(key)) problems.push(`${key}: not a term of this agreement`);
  }
  for (const term of definition) {
    const value = given.get(term.key);
    if (value === undefined || value === null) {
      if (term.required) problems.push(`${term.label}: is required`);
      continue;
    }
    const read = readTerm(term, value);
    if ("problem" in read) problems.push(`${term.label}: ${read.problem}`);
    else terms[term.key] = read.value;
  }
  for (const { key, label, after } of definition) {
    if (!after || !terms[key] || !terms[after]) continue;
    // YYYY-MM-DD sorts as dates do.
    if (terms[key] <= terms[after]) {
      const other = definition.find((d) => d.key === after)?.label;
      problems.push(`${label}: must be after ${other}`);
    }
  }
  return { terms, problems };
}
