import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Request, Response } from "express";
import { Prisma } from "@prisma/client";

/**
 * api#366: POST /role-requests/apply checks each role's required fields before
 * any document is stored, stores a left-out list column as [], and never
 * answers with Prisma's text. The service and file storage are stubbed; the
 * controller is real.
 */

// Applying is allowed unless a test says otherwise (api#527).
const whyCannotApply = vi.hoisted(() =>
  vi.fn(async (): Promise<string | null> => null),
);
const submitApplication = vi.hoisted(() =>
  vi.fn(async (_userId: string, _roleType: string, data: object) => ({
    id: "app-1",
    data,
  })),
);
vi.mock("../src/modules/role-request/role-request.service", () => ({
  default: { submitApplication, whyCannotApply },
  retiredRoleError: () => null,
}));
const storePrivateDocument = vi.hoisted(() =>
  vi.fn(async () => ({ id: "file-1" })),
);
vi.mock("../src/modules/file/file.service", () => ({
  default: { storePrivateDocument },
}));
vi.mock("../src/utils/private-files", () => ({
  signPrivateFiles: (v: unknown) => v,
}));
vi.mock("../src/infrastructure/socket/invalidate", () => ({
  announceAdminQueueChanged: vi.fn(),
  announceToUser: vi.fn(),
}));
vi.mock("../src/modules/category/category.repository", () => ({
  default: {
    getProviderSpecialties: vi.fn(async () => [{ slug: "dj", name: "DJ" }]),
  },
}));

const { default: RoleRequestCtrl } =
  await import("../src/modules/role-request/role-request.controller");

type Result = { statusCode: number; body: any };

// api#680: a complete Foxer application carries its five documents.
const DOCS = {
  validId1FileId: "f-id",
  nbiFileId: "f-nbi",
  tinIdFileId: "f-tin",
  birPermitFileId: "f-bir",
  selfieFileId: "f-selfie",
};

function apply(
  roleType: string,
  data: unknown,
  opts: {
    withFile?: boolean;
    raw?: boolean;
    files?: Record<string, object[]>;
    noDocs?: boolean;
  } = {},
): Promise<Result> {
  if (!opts.raw && !opts.noDocs && data && typeof data === "object") {
    data = { ...DOCS, ...(data as object) };
  }
  const res = {
    statusCode: 0,
    body: undefined as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
  };
  const req = {
    user: { userId: "u1" },
    body: { roleType, data: opts.raw ? data : JSON.stringify(data) },
    files:
      opts.files ??
      (opts.withFile ? { validId1: [{ originalname: "id.png" }] } : undefined),
  } as unknown as Request;
  return RoleRequestCtrl.apply(req, res as unknown as Response).then(
    () => res as Result,
  );
}

const venue = {
  businessName: "Fox Hall",
  contactNumber: "0917 123 4567",
  address: "1 Main St",
  tinNumber: "123-456-789-000",
};

const submitted = () =>
  submitApplication.mock.calls[0]?.[2] as Record<string, unknown>;

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

describe("Left-out specializations are stored as []", () => {
  it("Venue Foxer", async () => {
    const { statusCode } = await apply("venueFoxer", venue);

    expect(statusCode).toBe(201);
    expect(submitted().specializations).toEqual([]);
  });

  it("Event Foxer", async () => {
    const { statusCode } = await apply("eventFoxer", { bio: "Hi" });

    expect(statusCode).toBe(201);
    expect(submitted().specializations).toEqual([]);
  });

  it("Organizer", async () => {
    const { statusCode } = await apply("organizer", {
      bio: "Ran weddings",
      location: "Cebu",
      experience: 3,
      specializations: null,
      validId1FileId: "f1",
      backgroundClearanceFileId: "f2",
      selfieFileId: "f3",
    });

    expect(statusCode).toBe(201);
    expect(submitted().specializations).toEqual([]);
  });

  it("an Investor's interests", async () => {
    const { statusCode } = await apply("investor", { investmentRange: 5000 });

    expect(statusCode).toBe(201);
    expect(submitted().interests).toEqual([]);
  });

  it("keeps the specializations that were sent", async () => {
    await apply("venueFoxer", { ...venue, specializations: ["hotel"] });

    expect(submitted().specializations).toEqual(["hotel"]);
  });
});

describe("Required fields are checked before any document is stored", () => {
  it("lists every missing Venue Foxer field", async () => {
    const { statusCode, body } = await apply(
      "venueFoxer",
      { contactNumber: "0917 123 4567", businessName: "  " },
      { withFile: true },
    );

    expect(statusCode).toBe(400);
    expect(body.success).toBe(false);
    expect(body.code).toBe("VALIDATION");
    expect(body.fields).toEqual([
      { field: "businessName", message: "Business name is required." },
      { field: "address", message: "Address is required." },
      { field: "tinNumber", message: "TIN Number is required." },
    ]);
    expect(storePrivateDocument).not.toHaveBeenCalled();
    expect(submitApplication).not.toHaveBeenCalled();
  });

  it("refuses specializations that are not a list", async () => {
    const { statusCode, body } = await apply("venueFoxer", {
      ...venue,
      specializations: "hotel",
    });

    expect(statusCode).toBe(400);
    expect(body.message).toBe("Specializations must be a list.");
    expect(submitApplication).not.toHaveBeenCalled();
  });

  it("requires an Investor's investment range as a number", async () => {
    const missing = await apply("investor", { interests: ["tech"] });
    const text = await apply("investor", { investmentRange: "lots" });

    expect(missing.statusCode).toBe(400);
    expect(missing.body.message).toBe("Investment range is required.");
    expect(text.statusCode).toBe(400);
    expect(text.body.message).toBe("Investment range must be a number.");
    expect(submitApplication).not.toHaveBeenCalled();
  });

  it("answers unreadable application details plainly", async () => {
    const { statusCode, body } = await apply("eventFoxer", "{not json", {
      raw: true,
    });

    expect(statusCode).toBe(400);
    expect(body.message).toBe("The application details could not be read.");
    expect(submitApplication).not.toHaveBeenCalled();
  });
});

describe("Failures never echo Prisma's text", () => {
  it("answers an unexpected database error with a logged 500", async () => {
    submitApplication.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError(
        "Invalid `prisma.roleRequest.create()` invocation: Null constraint violation on the fields: (`specializations`)",
        { code: "P2011", clientVersion: "test" },
      ),
    );

    const { statusCode, body } = await apply("eventFoxer", {});

    expect(statusCode).toBe(500);
    expect(body.success).toBe(false);
    expect(body.code).toBe("INTERNAL");
    expect(console.error).toHaveBeenCalled();
  });

  it("answers a query Prisma refused with a fixed 400", async () => {
    submitApplication.mockRejectedValueOnce(
      new Prisma.PrismaClientValidationError(
        "Invalid `prisma.roleRequest.create()` invocation: Argument `x` is missing.",
        { clientVersion: "test" },
      ),
    );

    const { statusCode, body } = await apply("eventFoxer", {});

    expect(statusCode).toBe(400);
    expect(body.message).toBe("The request was not valid.");
    expect(body.message).not.toContain("prisma");
  });

  it("keeps the service's own message for the applicant", async () => {
    submitApplication.mockRejectedValueOnce(
      new Error("An application for the eventFoxer role is already pending"),
    );

    const { statusCode, body } = await apply("eventFoxer", {});

    expect(statusCode).toBe(400);
    expect(body).toEqual({
      success: false,
      message: "An application for the eventFoxer role is already pending",
    });
  });
});

describe("Portfolio links and files (app#371)", () => {
  it("refuses an Event Foxer link that isn't a web address, before storing anything", async () => {
    const res = await apply(
      "eventFoxer",
      { specializations: ["wedding"], portfolioUrls: ["javascript:alert(1)"] },
      { withFile: true },
    );
    expect(res.statusCode).toBe(400);
    expect(storePrivateDocument).not.toHaveBeenCalled();
    expect(submitApplication).not.toHaveBeenCalled();
  });

  it("stores an Event Foxer's links trimmed", async () => {
    const res = await apply("eventFoxer", {
      specializations: ["wedding"],
      portfolioUrls: [" https://behance.net/fox ", ""],
    });
    expect(res.statusCode).toBe(201);
    expect(submitted().portfolioUrls).toEqual(["https://behance.net/fox"]);
  });

  it("checks a Provider's links too", async () => {
    const res = await apply("providerFoxer", {
      specializations: ["dj"],
      portfolioUrls: ["portfolio"],
    });
    expect(res.statusCode).toBe(400);
    expect(submitApplication).not.toHaveBeenCalled();
  });

  it("stores a multipart portfolio as a portfolio, and IDs as documents", async () => {
    const res = await apply(
      "eventFoxer",
      { specializations: ["wedding"] },
      {
        files: {
          validId1: [{ originalname: "id.png" }],
          portfolioFile: [{ originalname: "cv.pdf" }],
        },
      },
    );
    expect(res.statusCode).toBe(201);
    const purposes = Object.fromEntries(
      storePrivateDocument.mock.calls.map((c) => {
        const [, file, purpose] = c as unknown as [
          string,
          { originalname: string },
          string,
        ];
        return [file.originalname, purpose];
      }),
    );
    expect(purposes).toEqual({ "id.png": "document", "cv.pdf": "portfolio" });
    expect(submitted().portfolioFileId).toBe("file-1");
  });
});

describe("Years of experience: 0 to 30, or up to 50 with a CV (api#423)", () => {
  it.each([
    ["eventFoxer", { specializations: ["wedding"] }],
    ["providerFoxer", { specializations: ["dj"] }],
  ])(
    "refuses a %s with 51 years, before storing anything",
    async (roleType, data) => {
      const res = await apply(
        roleType,
        { ...data, experience: "51" },
        { withFile: true },
      );
      expect(res.statusCode).toBe(400);
      expect(res.body.message).toBe(
        "Years of experience must be between 0 and 50",
      );
      expect(storePrivateDocument).not.toHaveBeenCalled();
      expect(submitApplication).not.toHaveBeenCalled();
    },
  );

  it("refuses an Event Foxer's experience that isn't whole years", async () => {
    const res = await apply("eventFoxer", {
      specializations: ["wedding"],
      experience: "2.5",
    });
    expect(res.statusCode).toBe(400);
    expect(submitApplication).not.toHaveBeenCalled();
  });

  it("stores an Event Foxer's 30 years as text, its column's type", async () => {
    const res = await apply("eventFoxer", {
      specializations: ["wedding"],
      experience: " 30 ",
    });
    expect(res.statusCode).toBe(201);
    expect(submitted().experience).toBe("30");
    expect(submitted().claimedExperience).toBeUndefined();
  });

  it("stores a Provider's 30 years as a number", async () => {
    const res = await apply("providerFoxer", {
      specializations: ["dj"],
      experience: "30",
    });
    expect(res.statusCode).toBe(201);
    expect(submitted().experience).toBe(30);
  });

  it.each([
    ["eventFoxer", { specializations: ["wedding"] }],
    ["providerFoxer", { specializations: ["dj"] }],
  ])(
    "refuses a %s claiming 31 years without a CV, before storing anything",
    async (roleType, data) => {
      const res = await apply(
        roleType,
        { ...data, experience: "31" },
        { withFile: true },
      );
      expect(res.statusCode).toBe(400);
      expect(res.body.message).toBe(
        "Claiming more than 30 years of experience needs a CV with references",
      );
      expect(storePrivateDocument).not.toHaveBeenCalled();
      expect(submitApplication).not.toHaveBeenCalled();
    },
  );

  it("keeps an Event Foxer's claim of 42 years as 40+ with an uploaded CV", async () => {
    const res = await apply("eventFoxer", {
      specializations: ["wedding"],
      experience: "42",
      portfolioFileId: "file-cv",
    });
    expect(res.statusCode).toBe(201);
    // Stored as its bracket's start: 40–44 is "40+".
    expect(submitted().experience).toBe("40");
    expect(submitted().claimedExperience).toBe(40);
  });

  it("keeps a Provider's claim of 50 years with a CV sent in the request", async () => {
    const res = await apply(
      "providerFoxer",
      { specializations: ["dj"], experience: "50" },
      { files: { portfolioFile: [{ originalname: "cv.pdf" }] } },
    );
    expect(res.statusCode).toBe(201);
    expect(submitted().experience).toBe(50);
    expect(submitted().claimedExperience).toBe(50);
    expect(submitted().portfolioFileId).toBe("file-1");
  });

  it("ignores a claimedExperience the client sends itself", async () => {
    const res = await apply("eventFoxer", {
      specializations: ["wedding"],
      experience: "5",
      claimedExperience: 50,
    });
    expect(res.statusCode).toBe(201);
    expect(submitted().claimedExperience).toBeUndefined();
  });

  it("still takes an application that leaves experience out", async () => {
    const res = await apply("eventFoxer", {
      specializations: ["wedding"],
      experience: "",
    });
    expect(res.statusCode).toBe(201);
  });
});

// api#527: someone who can't apply hears it first, before any field is
// checked or any upload stored.
describe("Who may apply is checked first", () => {
  it("refuses before checking fields or storing a document", async () => {
    whyCannotApply.mockResolvedValueOnce(
      "Event Coordinator is a Provider specialty. Apply as a Provider Foxer and pick Event coordinators.",
    );
    const res = await apply("organizer", {}, { withFile: true });
    expect(res.statusCode).toBe(400);
    expect(res.body.message).toMatch(/Provider specialty/);
    expect(storePrivateDocument).not.toHaveBeenCalled();
    expect(submitApplication).not.toHaveBeenCalled();
  });
});

describe("api#680: Foxer applications need their documents", () => {
  it.each([
    ["venueFoxer", venue],
    ["eventFoxer", { specializations: ["wedding"] }],
    ["providerFoxer", { specializations: ["dj"] }],
  ])(
    "refuses a %s application with no documents, naming them",
    async (roleType, data) => {
      const res = await apply(roleType, data, { noDocs: true });
      expect(res.statusCode).toBe(400);
      expect(res.body.message).toMatch(/Missing documents: a valid ID/);
      expect(res.body.message).toMatch(/a verification selfie/);
      expect(submitApplication).not.toHaveBeenCalled();
    },
  );

  it("names only what is missing", async () => {
    const { nbiFileId: _n, ...rest } = DOCS;
    const res = await apply(
      "venueFoxer",
      { ...venue, ...rest },
      { noDocs: true },
    );
    expect(res.statusCode).toBe(400);
    expect(res.body.message).toBe("Missing documents: an NBI clearance");
  });

  it("doesn't ask a verified person for their ID and selfie again", async () => {
    const { prisma } = await import("../src/utils/prisma");
    const spy = vi
      .spyOn(prisma.identityVerification, "findFirst")
      .mockResolvedValueOnce({ id: "iv1" } as never);
    const { validId1FileId: _i, selfieFileId: _s, ...business } = DOCS;
    const res = await apply(
      "venueFoxer",
      { ...venue, ...business },
      { noDocs: true },
    );
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: "u1", status: "approved" } }),
    );
    expect(res.statusCode).toBe(201);
    spy.mockRestore();
  });
});
