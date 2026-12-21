import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Request, Response } from "express";

/**
 * api#817: first, middle and last name are kept apart, and `name` is always
 * the whole name joined from them. PUT /profile edits any of them and joins
 * `name` again from what was sent and what is stored. The repository is
 * stubbed; the rules and validation are real.
 */

const repo = vi.hoisted(() => ({
  findNameParts: vi.fn(),
  findByUsernameExcludingUserId: vi.fn(async () => null),
  updateProfile: vi.fn(async (_id: string, data: object) => ({
    id: "u1",
    ...data,
  })),
}));
vi.mock("../src/modules/profile/profile.repository", () => ({
  default: repo,
}));
vi.mock("../src/infrastructure/auth/better-auth", () => ({
  auth: { api: {} },
}));
vi.mock("../src/modules/onboarding/onboarding.service", () => ({
  default: { syncDetectedSteps: vi.fn(async () => {}) },
}));
vi.mock("../src/modules/auth/sessions.service", () => ({
  revokeAllSessions: vi.fn(),
}));
vi.mock("../src/modules/audit/audit.service", () => ({
  recordChange: vi.fn(),
}));
vi.mock("../src/modules/fx/fx.service", () => ({
  SUPPORTED_CURRENCIES: ["PHP", "USD"],
}));
vi.mock("../src/utils/prisma", () => ({ prisma: {} }));

const { default: ProfileSvc } =
  await import("../src/modules/profile/profile.service");
const { default: ProfileCtrl } =
  await import("../src/modules/profile/profile.controller");
const { joinName, NAME_PART_MAX } = await import("../src/utils/person-name");

const stored = { firstName: "Juan", middleName: "Santos", lastName: "Cruz" };

beforeEach(() => {
  vi.clearAllMocks();
  repo.findNameParts.mockResolvedValue(stored);
});

describe("joinName", () => {
  it("joins first, middle and last", () => {
    expect(joinName(stored)).toBe("Juan Santos Cruz");
  });

  it("leaves out a missing or blank middle name", () => {
    expect(joinName({ ...stored, middleName: null })).toBe("Juan Cruz");
    expect(joinName({ ...stored, middleName: "  " })).toBe("Juan Cruz");
  });
});

describe("ProfileSvc.updateProfile name parts", () => {
  it("joins name again from the part sent and the ones stored", async () => {
    await ProfileSvc.updateProfile("u1", { lastName: "Reyes" });
    expect(repo.updateProfile).toHaveBeenCalledWith(
      "u1",
      expect.objectContaining({
        firstName: "Juan",
        middleName: "Santos",
        lastName: "Reyes",
        name: "Juan Santos Reyes",
      }),
    );
  });

  it("clears the middle name when it is sent empty", async () => {
    await ProfileSvc.updateProfile("u1", { middleName: "" });
    expect(repo.updateProfile).toHaveBeenCalledWith(
      "u1",
      expect.objectContaining({ middleName: null, name: "Juan Cruz" }),
    );
  });

  it("refuses a part alone on an account that has no parts yet", async () => {
    repo.findNameParts.mockResolvedValue({
      firstName: null,
      middleName: null,
      lastName: null,
    });
    await expect(
      ProfileSvc.updateProfile("u1", { firstName: "Ana" }),
    ).rejects.toMatchObject({ field: "lastName" });
    expect(repo.updateProfile).not.toHaveBeenCalled();
  });

  it("leaves name alone when no part is sent", async () => {
    await ProfileSvc.updateProfile("u1", { name: "Juan dela Cruz" });
    expect(repo.findNameParts).not.toHaveBeenCalled();
    expect(repo.updateProfile).toHaveBeenCalledWith(
      "u1",
      expect.objectContaining({ name: "Juan dela Cruz" }),
    );
  });
});

describe("PUT /profile name parts validation", () => {
  const put = async (body: object) => {
    const res = { status: vi.fn(), json: vi.fn() };
    res.status.mockReturnValue(res);
    await ProfileCtrl.updateProfile(
      { user: { userId: "u1" }, body } as unknown as Request,
      res as unknown as Response,
    );
    return {
      status: res.status.mock.calls[0]?.[0],
      body: res.json.mock.calls[0]?.[0],
    };
  };

  it("trims the parts it saves", async () => {
    const res = await put({ firstName: "  Ana ", lastName: " Reyes " });
    expect(res.status).toBe(200);
    expect(repo.updateProfile).toHaveBeenCalledWith(
      "u1",
      expect.objectContaining({ firstName: "Ana", lastName: "Reyes" }),
    );
  });

  it("refuses name sent with the parts", async () => {
    const res = await put({ name: "X", firstName: "Ana" });
    expect(res.status).toBe(400);
    expect(repo.updateProfile).not.toHaveBeenCalled();
  });

  it("refuses an empty first name, naming the field", async () => {
    const res = await put({ firstName: "  " });
    expect(res.status).toBe(400);
    expect(res.body.field).toBe("firstName");
  });

  it("refuses a part over the limit", async () => {
    const res = await put({ lastName: "x".repeat(NAME_PART_MAX + 1) });
    expect(res.status).toBe(400);
    expect(res.body.field).toBe("lastName");
  });
});
