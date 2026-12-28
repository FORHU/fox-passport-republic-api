import { describe, expect, it } from "vitest";
import {
  canonicalJson,
  hasUnfinishedText,
  missingClauses,
  missingTerms,
} from "../src/modules/agreement/agreement.content";
import {
  checkTerms,
  definitionProblems,
  type TermDefinition,
} from "../src/modules/agreement/agreement.terms";
import { EVENT_FOXER_DRAFT } from "../src/modules/agreement/event-foxer.draft";

const term = (
  key: string,
  type: TermDefinition["type"],
  extra: Partial<TermDefinition> = {},
): TermDefinition => ({ key, label: key, type, required: false, ...extra });

const DEFINITION = [
  term("rate", "percentage", { required: true }),
  term("cap", "money"),
  term("days", "integer"),
  term("starts", "date"),
  term("ends", "date", { after: "starts" }),
  term("notes", "text"),
];
const problems = (input: Record<string, unknown>) =>
  checkTerms(DEFINITION, input).problems;

describe("commercial terms (api#942)", () => {
  it("stores money and percentages as decimal strings", () => {
    expect(
      checkTerms(DEFINITION, { rate: "12.5", cap: "1500", days: 7 }),
    ).toEqual({
      terms: { rate: "12.50", cap: "1500.00", days: 7 },
      problems: [],
    });
  });

  it.each(["0", "100", "100.00"])("accepts %s percent", (rate) => {
    expect(problems({ rate })).toEqual([]);
  });

  it.each(["100.01", "101", "-1", "1.234", "", "1e1", 12.5, 10])(
    "refuses %s as a percentage",
    (rate) => {
      expect(problems({ rate })).toHaveLength(1);
    },
  );

  it("refuses money as a number, a fraction of a day and a day that doesn't exist", () => {
    expect(problems({ rate: "1", cap: 1500 })).toHaveLength(1);
    expect(problems({ rate: "1", days: 1.5 })).toHaveLength(1);
    expect(problems({ rate: "1", starts: "2027-02-30" })).toHaveLength(1);
  });

  it("refuses a missing required term and an unknown key, naming both", () => {
    const found = problems({ surprise: "x" });
    expect(found).toHaveLength(2);
    expect(found.join()).toContain("surprise");
    expect(found.join()).toContain("rate");
  });

  it("isn't fooled by a term named like an object's own members", () => {
    const definition = [term("constructor", "text", { required: true })];
    expect(checkTerms(definition, {}).problems).toHaveLength(1);
  });

  it("refuses dates out of order", () => {
    const starts = "2027-01-10";
    expect(problems({ rate: "1", starts, ends: "2027-01-10" })).toHaveLength(1);
    expect(problems({ rate: "1", starts, ends: "2027-01-11" })).toEqual([]);
  });

  it("refuses a definition whose `after` isn't another date", () => {
    expect(definitionProblems(DEFINITION)).toEqual([]);
    expect(
      definitionProblems([term("ends", "date", { after: "rate" })]),
    ).toHaveLength(1);
    expect(
      definitionProblems([term("ends", "date", { after: "ends" })]),
    ).toHaveLength(1);
  });
});

describe("what is signed", () => {
  it("serializes the same content the same way, whatever the key order", () => {
    expect(canonicalJson({ b: [{ y: 1, x: null }], a: "é" })).toBe(
      canonicalJson({ a: "é", b: [{ x: null, y: 1 }] }),
    );
    expect(canonicalJson(["a", "b"])).not.toBe(canonicalJson(["b", "a"]));
  });
});

describe("unfinished text", () => {
  const clean = { title: "Agreement", clauses: [], termsDefinition: [] };
  const inTitle = (title: string) => hasUnfinishedText({ ...clean, title });

  it.each([
    "[TO BE DECIDED: rate]",
    "[ to  be\ndecided ]",
    "[To\u00a0Be\u200b Decided]",
    "Draft \u2013 NOT  legal advice",
  ])("finds %j", (text) => {
    expect(inTitle(text)).toBe(true);
  });

  it("looks in term labels and text terms, and leaves ordinary text alone", () => {
    const label = "[to be decided] rate";
    const termsDefinition = [term("rate", "text", { label })];
    expect(hasUnfinishedText({ ...clean, termsDefinition })).toBe(true);
    expect(hasUnfinishedText({ ...clean, terms: { notes: label } })).toBe(true);
    expect(inTitle("The date will be decided by both sides")).toBe(false);
  });
});

describe("required terms", () => {
  it("names one that is missing, optional or of another type", () => {
    const terms = EVENT_FOXER_DRAFT.termsDefinition;
    const change = (patch: Partial<TermDefinition>) =>
      terms.map((t) => (t.key === "payoutDays" ? { ...t, ...patch } : t));
    for (const definition of [
      terms.filter((t) => t.key !== "payoutDays"),
      change({ required: false }),
      change({ type: "text" }),
    ]) {
      expect(missingTerms("eventFoxer", definition)).toEqual(["payoutDays"]);
    }
  });
});

describe("the Event Foxer draft text", () => {
  it("has every required clause, and is marked as unfinished", () => {
    const { title, clauses, termsDefinition } = EVENT_FOXER_DRAFT;
    expect(missingClauses("eventFoxer", clauses)).toEqual([]);
    expect(missingTerms("eventFoxer", termsDefinition)).toEqual([]);
    expect(title).toContain(
      "DRAFT - not legal advice, needs review by a Philippine lawyer",
    );
    expect(hasUnfinishedText(EVENT_FOXER_DRAFT)).toBe(true);
    expect(definitionProblems(termsDefinition)).toEqual([]);
  });
});
