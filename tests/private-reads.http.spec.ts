import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { signTestSession } from "./helpers/test-session";

/**
 * Signed-in reads that returned other people's private data (api#681, audit
 * SEC-05): a user's email and system role, an Event Foxer's events, and a
 * booking's edit request.
 */

const findUserById = vi.hoisted(() => vi.fn());
const findByOrganizer = vi.hoisted(() => vi.fn());
const findLatestForBooking = vi.hoisted(() => vi.fn());
const findEditById = vi.hoisted(() => vi.fn());
const findAssetBooking = vi.hoisted(() => vi.fn());

vi.mock("../src/modules/users/users.repository", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../src/modules/users/users.repository")
    >();
  actual.default.findUserById = findUserById;
  return actual;
});
vi.mock("../src/modules/event/event.repository", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../src/modules/event/event.repository")
    >();
  actual.default.findByOrganizer = findByOrganizer;
  return actual;
});
vi.mock(
  "../src/modules/booking-edit-request/booking-edit-request.repository",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("../src/modules/booking-edit-request/booking-edit-request.repository")
      >();
    actual.default.findLatestForBooking = findLatestForBooking;
    actual.default.findById = findEditById;
    return actual;
  },
);
vi.mock(
  "../src/modules/asset-booking/asset-booking.repository",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("../src/modules/asset-booking/asset-booking.repository")
      >();
    actual.default.findById = findAssetBooking;
    return actual;
  },
);

import apiApp from "../src/app";

const as = (userId: string, systemRole = "user", roleType: string[] = []) =>
  `Bearer ${signTestSession({ userId, systemRole, roleType })}`;

const USER = {
  id: "target",
  name: "Target",
  username: "target",
  email: "target@example.com",
  imgId: null,
  city: "Manila",
  state: null,
  country: "Philippines",
  systemRole: "admin",
  roleType: [],
  isEmailVerified: true,
  createdAt: new Date("2026-12-01T00:00:00Z"),
};

beforeEach(() => {
  vi.clearAllMocks();
  findUserById.mockResolvedValue(USER);
  findByOrganizer.mockResolvedValue({ events: [{ id: "e1" }], total: 1 });
  findAssetBooking.mockResolvedValue({
    id: "ab1",
    userId: "citizen",
    asset: { ownerId: "owner" },
  });
  const edit = {
    id: "edit1",
    assetBookingId: "ab1",
    serviceBookingId: null,
    bookingId: null,
    status: "pending",
    // Overdue, so a participant's read expires it.
    expiresAt: new Date(Date.now() - 60_000),
    appliedAt: null,
    deltaPaymentIntentId: null,
  };
  findLatestForBooking.mockResolvedValue(edit);
  // Read again once it was expired.
  findEditById.mockResolvedValue({ ...edit, status: "expired" });
});

describe("GET /users/:id", () => {
  const get = (auth: string) =>
    request(apiApp).get("/api/v1/users/target").set("Authorization", auth);

  it("hides email, system role and verification from someone else", async () => {
    const res = await get(as("someone-else"));
    expect(res.status).toBe(200);
    expect(res.body.name).toBe("Target");
    expect(res.body).not.toHaveProperty("email");
    expect(res.body).not.toHaveProperty("systemRole");
    expect(res.body).not.toHaveProperty("isEmailVerified");
  });

  it("shows them to the user themselves", async () => {
    const res = await get(as("target"));
    expect(res.body.email).toBe("target@example.com");
    expect(res.body.systemRole).toBe("admin");
  });

  it("shows them to an admin who can read users", async () => {
    const res = await get(as("an-admin", "admin"));
    expect(res.body.email).toBe("target@example.com");
  });
});

describe("GET /events?organizerId=", () => {
  const list = (organizerId: string, auth: string) =>
    request(apiApp)
      .get("/api/v1/events")
      .query({ organizerId })
      .set("Authorization", auth);

  it("refuses another organizer's events", async () => {
    const res = await list(
      "organizer",
      as("someone-else", "user", ["eventFoxer"]),
    );
    expect(res.status).toBe(403);
    expect(findByOrganizer).not.toHaveBeenCalled();
  });

  it("lists your own events", async () => {
    const res = await list(
      "organizer",
      as("organizer", "user", ["eventFoxer"]),
    );
    expect(res.status).toBe(200);
    expect(res.body.events).toEqual([{ id: "e1" }]);
  });

  it("lets an admin list anyone's", async () => {
    const res = await list("organizer", as("an-admin", "admin"));
    expect(res.status).toBe(200);
  });
});

describe("GET /booking-edit-requests", () => {
  const read = (auth: string) =>
    request(apiApp)
      .get("/api/v1/booking-edit-requests")
      .query({ bookingKind: "asset", bookingId: "ab1" })
      .set("Authorization", auth);

  it("answers 'none' to someone outside the booking, and doesn't expire it", async () => {
    const res = await read(as("someone-else"));
    expect(res.status).toBe(200);
    expect(res.body.data).toBeNull();
    expect(findEditById).not.toHaveBeenCalled();
  });

  it("shows it to the booker and the owner", async () => {
    for (const viewer of ["citizen", "owner"]) {
      const res = await read(as(viewer));
      expect(res.body.data.id).toBe("edit1");
      expect(res.body.data.status).toBe("expired");
    }
  });

  it("shows it to an admin who can read every booking", async () => {
    const res = await read(as("an-admin", "admin"));
    expect(res.body.data.id).toBe("edit1");
  });
});
