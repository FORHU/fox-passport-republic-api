import { describe, expect, it } from "vitest";
import { suppliersNotReadyMessage } from "../src/modules/event-template/suppliers-not-ready";

// api#748: a declined line is not "waiting".
describe("suppliersNotReadyMessage", () => {
  const rule = "Every required Supplier must accept before review.";

  it("keeps the waiting wording for unanswered lines", () => {
    expect(
      suppliersNotReadyMessage(
        [{ name: "Sky Hall", matchRequestStatus: "pending" }],
        rule,
      ),
    ).toBe(`Waiting on Sky Hall. ${rule}`);
  });

  it("names a declined line and says to remove or replace it", () => {
    expect(
      suppliersNotReadyMessage(
        [{ name: "Stage Speakers XL", matchRequestStatus: "declined" }],
        rule,
      ),
    ).toBe(`Stage Speakers XL declined: remove or replace it. ${rule}`);
  });

  it("separates declined, expired and waiting lines", () => {
    expect(
      suppliersNotReadyMessage(
        [
          { name: "Speakers", matchRequestStatus: "declined" },
          { name: "DJ", matchRequestStatus: "expired" },
          { name: null, matchRequestStatus: "pending" },
        ],
        rule,
      ),
    ).toBe(
      `Speakers declined; DJ didn't answer in time: remove or replace them. Waiting on a Supplier. ${rule}`,
    );
  });
});
