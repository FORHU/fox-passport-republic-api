import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Setting a package's booking windows (api#675). Only its owner can, and
 * only as a valid pair: a priority date needs a later public date. An update
 * is checked against what the package will hold after it, so clearing one
 * date can't leave a priority date without a public one. Changes show in the
 * package's History.
 */

const repo = vi.hoisted(() => ({
  findTemplateById: vi.fn(),
  createTemplate: vi.fn(async (data: Record<string, unknown>) => ({
    ...data,
    owner: { id: "foxer", commissionPct: 10 },
    templateAssets: [],
    templateServices: [],
    templateVenues: [],
  })),
  updateTemplate: vi.fn(async () => ({
    owner: { id: "foxer", commissionPct: 10 },
    templateAssets: [],
    templateServices: [],
    templateVenues: [],
  })),
}));
vi.mock("../src/modules/event-template/event-template.repository", () => ({
  default: repo,
}));

const audit = vi.hoisted(() => ({
  recordChangeBy: vi.fn(async () => undefined),
  listAuditForTarget: vi.fn(),
}));
vi.mock("../src/modules/audit/audit.service", () => audit);
const templateCache = vi.hoisted(() => ({
  cached: vi.fn(async (_k: string, _t: number, produce: () => unknown) => produce()),
  invalidateAll: vi.fn(async () => undefined),
}));
vi.mock("../src/utils/cache-namespaces", async (orig) => ({
  ...(await orig<object>()),
  eventTemplateCache: templateCache,
}));

import EventTemplateSvc from "../src/modules/event-template/event-template.service";

const PRIORITY = new Date("2027-03-01T00:00:00Z");
const PUBLIC = new Date("2027-03-08T00:00:00Z");
const INVALID = { status: 400, code: "BOOKING_WINDOW_INVALID" };

const PACKAGE = {
  id: "t1",
  ownerId: "foxer",
  name: "Fiesta Birthday",
  description: "A party",
  maxAttendees: 100,
  isPublic: true,
  images: [],
  priorityOpenAt: null as Date | null,
  publicOpenAt: null as Date | null,
};

const stored = (window: Partial<typeof PACKAGE> = {}) =>
  repo.findTemplateById.mockResolvedValue({
    ...structuredClone(PACKAGE),
    ...window,
  });

const update = (data: Record<string, unknown>, ownerId = "foxer") =>
  EventTemplateSvc.updateTemplate({ id: "t1", ownerId, data });

const create = (window: Record<string, unknown>) =>
  EventTemplateSvc.createTemplate({
    ownerId: "foxer",
    name: "Fiesta Birthday",
    category: "party" as never,
    ...window,
  });

beforeEach(() => {
  vi.clearAllMocks();
  stored();
});

describe("createTemplate booking windows", () => {
  it("saves a valid pair, or a public date alone", async () => {
    await create({ priorityOpenAt: PRIORITY, publicOpenAt: PUBLIC });
    await create({ publicOpenAt: PUBLIC });
    expect(repo.createTemplate).toHaveBeenCalledTimes(2);
    expect(repo.createTemplate).toHaveBeenCalledWith(
      expect.objectContaining({ priorityOpenAt: PRIORITY, publicOpenAt: PUBLIC }),
    );
  });

  it("refuses a priority date without a later public date, saving nothing", async () => {
    await expect(create({ priorityOpenAt: PRIORITY })).rejects.toMatchObject(
      INVALID,
    );
    await expect(
      create({ priorityOpenAt: PUBLIC, publicOpenAt: PRIORITY }),
    ).rejects.toMatchObject(INVALID);
    expect(repo.createTemplate).not.toHaveBeenCalled();
  });
});

describe("updateTemplate booking windows", () => {
  it("refuses another user's change before checking or saving anything", async () => {
    await expect(
      update({ priorityOpenAt: PRIORITY, publicOpenAt: PUBLIC }, "someone"),
    ).rejects.toMatchObject({ status: 403 });
    expect(repo.updateTemplate).not.toHaveBeenCalled();
  });

  it("checks the request's dates over the stored ones", async () => {
    stored({ publicOpenAt: PUBLIC });
    // Adding a priority date to a stored public date: valid.
    await update({ priorityOpenAt: PRIORITY });
    expect(repo.updateTemplate).toHaveBeenCalledTimes(1);
  });

  it("refuses clearing the public date while a priority date stays", async () => {
    stored({ priorityOpenAt: PRIORITY, publicOpenAt: PUBLIC });
    await expect(update({ publicOpenAt: null })).rejects.toMatchObject(
      INVALID,
    );
    expect(repo.updateTemplate).not.toHaveBeenCalled();
  });

  it("refuses a priority date on or after the stored public date", async () => {
    stored({ publicOpenAt: PRIORITY });
    await expect(update({ priorityOpenAt: PUBLIC })).rejects.toMatchObject(
      INVALID,
    );
    expect(repo.updateTemplate).not.toHaveBeenCalled();
  });

  it("clears both dates together", async () => {
    stored({ priorityOpenAt: PRIORITY, publicOpenAt: PUBLIC });
    await update({ priorityOpenAt: null, publicOpenAt: null });
    expect(repo.updateTemplate).toHaveBeenCalledWith("t1", {
      priorityOpenAt: null,
      publicOpenAt: null,
    });
  });

  it("retires cached packages when a window changes, so booking sees the new dates", async () => {
    await update({ priorityOpenAt: PRIORITY, publicOpenAt: PUBLIC });
    expect(templateCache.invalidateAll).toHaveBeenCalledTimes(1);
  });

  it("leaves the window alone, unchecked, when an edit doesn't touch it", async () => {
    await update({ maxAttendees: 120 });
    expect(repo.updateTemplate).toHaveBeenCalledTimes(1);
  });

  it("records window changes in the History, and not an unchanged date", async () => {
    stored({ publicOpenAt: PUBLIC });
    await update({
      priorityOpenAt: PRIORITY,
      // The same instant as stored, as a new Date: not a change.
      publicOpenAt: new Date(PUBLIC.getTime()),
    });
    expect(audit.recordChangeBy).toHaveBeenCalledWith(
      "foxer",
      "package.edit",
      "t1",
      {
        changes: {
          priorityOpenAt: { from: null, to: PRIORITY.toISOString() },
        },
      },
    );
  });
});
