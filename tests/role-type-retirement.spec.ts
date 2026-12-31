import { RoleType } from "@prisma/client";
import { describe, expect, it } from "vitest";

describe("retired Organizer account role", () => {
  it("is not part of the current User RoleType enum", () => {
    expect(Object.values(RoleType)).not.toContain("organizer");
  });
});
