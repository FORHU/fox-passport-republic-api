import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * A private Place's street, coordinates and notes are read only in the place
 * module, which decides who gets them (api#840). Anything else that needs an
 * address asks PlaceAccessSvc; this fails when a new query goes around it.
 */
const SRC = path.resolve(__dirname, "../src");
const HOME = "modules/place/";

/** Read inside the API and never returned: distances for a host's swap. */
const INTERNAL = ["modules/event-transaction/event-edit.service.ts"];

const files = readdirSync(SRC, { recursive: true, encoding: "utf8" })
  .map((f) => f.replace(/\\/g, "/"))
  .filter((f) => f.endsWith(".ts") && !f.startsWith(HOME));

/** An embedded Place read whole, or with one of its private columns. */
const PRIVATE_PLACE =
  /\bplace:\s*(true\b|\{\s*include\b|\{\s*select:\s*\{[^}]*\b(addressLine|lat|lng|notes)\b)/;

describe("a private Place's address is read in one module", () => {
  it("no other file names the street address", () => {
    const found = files.filter((f) =>
      /\baddressLine\b/.test(readFileSync(path.join(SRC, f), "utf8")),
    );
    expect(found).toEqual([]);
  });

  it("no other query selects a Place's private columns", () => {
    const found = files.filter((f) =>
      PRIVATE_PLACE.test(readFileSync(path.join(SRC, f), "utf8")),
    );
    expect(found).toEqual(INTERNAL);
  });

  it("recognises the shapes it looks for", () => {
    for (const query of [
      "place: true",
      "place: { select: { name: true, lat: true } }",
      "place: { include: { creator: true } }",
    ]) {
      expect(query).toMatch(PRIVATE_PLACE);
    }
    expect("place: { select: PUBLIC_PLACE_SELECT }").not.toMatch(PRIVATE_PLACE);
  });
});
