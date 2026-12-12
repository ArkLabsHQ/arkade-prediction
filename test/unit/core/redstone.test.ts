import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { hex } from "@scure/base";
import { latestPackages, packageSignerKey, priceReport, type RedStonePackage } from "../../../src/core/redstone.js";

const packages: RedStonePackage[] = JSON.parse(readFileSync(new URL("../../fixtures/redstone/btc-packages.json", import.meta.url), "utf8")).BTC;

describe("RedStone packages", () => {
    it("recovers each signer's key from its own signature", () => {
        const keys = packages.map(packageSignerKey).map((k) => hex.encode(k));
        expect(new Set(keys).size).toBe(5);
        expect(keys.every((k) => k.startsWith("10") && k.length === 68)).toBe(true);
        expect(() => packageSignerKey({ ...packages[0]!, signerAddress: packages[1]!.signerAddress })).toThrow(/does not recover/);
    });

    it("puts each signer's own value in its committed slot and leaves missing signers empty", () => {
        const signers = packages.map(packageSignerKey).reverse();
        const report = priceReport("BTC", packages.slice(1), signers, BigInt(packages[0]!.timestampMilliseconds));
        expect(report.signatures.map((s) => s.length)).toEqual([64, 64, 64, 64, 0]);
        expect(report.values.every((v) => v.length === 32) && report.stamps.every((t) => t.length === 6)).toBe(true);
        expect(report.prices.reverse().slice(1)).toEqual(packages.slice(1).map((p) => BigInt(Math.round(p.dataPoints[0]!.value * 1e8))));
        const present = report.prices.filter((x): x is bigint => x !== undefined).sort((x, y) => (x < y ? -1 : 1));
        expect(report.price).toBe(present[2]);
    });

    it("fetches a feed with an API key and recovers a missing signer address from the package", async () => {
        const { signerAddress, ...original } = packages[0]!;
        const input = {
            ...original,
            dataPoints: original.dataPoints.map((x) => ({ ...x, value: String(x.value) })),
        };
        const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ BTC: [input] }));
        const fetched = await latestPackages("BTC", fetcher, { url: "https://example.test", apiKey: "test-key" });
        expect(String(fetcher.mock.calls[0]?.[0])).toBe(
            "https://example.test/v2/data-packages/latest-by-data-feeds/redstone-primary-prod?dataFeedIds=BTC",
        );
        expect(fetcher.mock.calls[0]?.[1]).toMatchObject({ headers: { "x-api-key": "test-key" }, redirect: "error" });
        expect(fetched[0]).toMatchObject({ signerAddress: signerAddress.toLowerCase(), dataPoints: original.dataPoints });
        await expect(latestPackages("BTC", fetcher, { url: "http://example.test", apiKey: "test-key" })).rejects.toThrow("HTTPS");
        expect(fetcher).toHaveBeenCalledTimes(1);
    });
});
