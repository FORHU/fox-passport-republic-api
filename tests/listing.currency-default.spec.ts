import { describe, it, expect, vi, afterEach } from "vitest";

/**
 * api#668 (audit INT-04): a gear or service listing created without a
 * currency gets its country's (PHP by default), the currency every payment is
 * charged in. The old USD default made a web-built listing unpayable
 * (CURRENCY_MISMATCH).
 */

import AssetSvc from "../src/modules/asset/asset.service";
import AssetRepo from "../src/modules/asset/asset.repository";
import ServiceSvc from "../src/modules/service/service.service";
import ServiceRepo from "../src/modules/service/service.repository";
import { currencyChanges } from "../prisma/backfill/listing-currency";

afterEach(() => vi.restoreAllMocks());

const draft = { ownerId: "u1", name: "Speaker", status: "draft" } as const;

function stored(kind: "asset" | "service") {
  const spy =
    kind === "asset"
      ? vi
          .spyOn(AssetRepo, "createAsset")
          .mockImplementation(async (d: unknown) => d as never)
      : vi
          .spyOn(ServiceRepo, "createService")
          .mockImplementation(async (d: unknown) => d as never);
  return () => (spy.mock.calls[0][0] as { currency: string }).currency;
}

const create = (kind: "asset" | "service", extra: object = {}) =>
  kind === "asset"
    ? AssetSvc.createAsset({
        ...draft,
        category: "sound_system",
        ...extra,
      } as never)
    : ServiceSvc.createService({
        ...draft,
        category: "photography",
        ...extra,
      } as never);

describe.each(["asset", "service"] as const)(
  "a new %s listing's currency (api#668)",
  (kind) => {
    it("is PHP when neither a currency nor a country is given", async () => {
      const currency = stored(kind);
      await create(kind);
      expect(currency()).toBe("PHP");
    });

    it("is PHP for a listing in the Philippines", async () => {
      const currency = stored(kind);
      await create(kind, { country: "Philippines" });
      expect(currency()).toBe("PHP");
    });

    it("keeps a currency the app sent", async () => {
      const currency = stored(kind);
      await create(kind, { currency: "PHP", country: "Philippines" });
      expect(currency()).toBe("PHP");
    });
  },
);

describe("listing currency backfill (api#668)", () => {
  it("moves USD listings to their country's currency, without converting", () => {
    expect(
      currencyChanges("assets", [
        { id: "a1", country: "Philippines" },
        { id: "a2", country: null },
        { id: "a3", country: "Unknown Country" },
      ]),
    ).toEqual([
      { table: "assets", id: "a1", country: "Philippines", to: "PHP" },
      { table: "assets", id: "a2", country: null, to: "PHP" },
      { table: "assets", id: "a3", country: "Unknown Country", to: "PHP" },
    ]);
  });

  it("leaves a listing whose country is charged in USD", () => {
    expect(
      currencyChanges("services", [
        { id: "s1", country: "United States" },
        { id: "s2", country: "Philippines" },
      ]),
    ).toEqual([
      { table: "services", id: "s2", country: "Philippines", to: "PHP" },
    ]);
  });
});
