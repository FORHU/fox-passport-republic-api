import { describe, it, expect } from "vitest";
import {
  mayReceiveMatchRequest,
  maySendMatchRequest,
} from "../src/utils/match-request-roles";

/**
 * Who takes part in a match request (api#608; requirements 13a, 13b): only a
 * Citizen sends, only an Event Foxer receives.
 */
describe("who may send a match request", () => {
  it("lets a Citizen send: a plain user with no supply role", () => {
    expect(maySendMatchRequest({ systemRole: "user", roleType: [] })).toBe(
      true,
    );
  });

  it.each([
    [["eventFoxer"]],
    [["venueFoxer"]],
    [["providerFoxer"]],
    // Investor and Event Coordinator are Provider specialties: always with
    // providerFoxer, and refused on their own too (defense in depth).
    [["providerFoxer", "investor"]],
    [["investor"]],
    [["providerFoxer", "organizer"]],
    [["eventFoxer", "venueFoxer"]],
  ])("refuses an account holding %j", (roleType) => {
    expect(maySendMatchRequest({ systemRole: "user", roleType })).toBe(false);
  });

  it.each(["admin", "admin_secretary"])(
    "refuses an admin account (%s), even with no supply role",
    (systemRole) => {
      expect(maySendMatchRequest({ systemRole, roleType: [] })).toBe(false);
    },
  );

  it("refuses an unknown system role", () => {
    expect(maySendMatchRequest({ systemRole: "", roleType: [] })).toBe(false);
  });
});

describe("who may receive a match request", () => {
  it.each([[["eventFoxer"]], [["eventFoxer", "venueFoxer"]]])(
    "lets an Event Foxer receive (%j)",
    (roleType) => {
      expect(mayReceiveMatchRequest({ roleType })).toBe(true);
    },
  );

  it.each([
    [[]],
    [["venueFoxer"]],
    [["providerFoxer"]],
    [["providerFoxer", "investor"]],
    [["providerFoxer", "organizer"]],
  ])("refuses anyone without eventFoxer (%j)", (roleType) => {
    expect(mayReceiveMatchRequest({ roleType })).toBe(false);
  });
});
