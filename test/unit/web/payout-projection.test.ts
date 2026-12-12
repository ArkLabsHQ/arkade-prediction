import { describe, expect, it } from "vitest";
import type { CoinJson, MarketJson } from "../../../src/shared/api.js";
import { payoutProjection } from "../../../src/web/payoutProjection.js";

const market = {
    terms: { assets: { ctrl: "ctrl", yes: "yes", no: "no" }, unitSats: "1001" },
    vault: { phase: "open", outcome: null },
} as MarketJson;

function coin(yes: string, no: string, valueSats = "330", vout = 0): CoinJson {
    return {
        txid: "a".repeat(64), vout, valueSats,
        assets: ([
            { assetId: "yes", amount: yes },
            { assetId: "no", amount: no },
        ]).filter(a => a.amount !== ""),
    };
}

function resolved(outcome: MarketJson["vault"]["outcome"]): MarketJson {
    return { ...market, vault: { ...market.vault, phase: "resolved", outcome } };
}

describe("automatic payout projection", () => {
    it("uses the better of the two outcomes and includes each actual deposit", () => {
        expect(payoutProjection(market, [coin("2", "1", "500"), coin("", "2", "330", 1)])).toEqual({
            yes: 2n, no: 3n, deposit: 830n, maximum: 3833n, expected: null,
        });
    });

    it("combines a matching recorded outcome and deposit", () => {
        expect(payoutProjection(resolved("yes"), [coin("2", "4", "700")])).toEqual({
            yes: 2n, no: 4n, deposit: 700n, maximum: 4704n, expected: 2702n,
        });
    });

    it("expects only the deposit when all shares lose", () => {
        expect(payoutProjection(resolved("no"), [coin("1", "")])).toMatchObject({
            deposit: 330n, maximum: 1331n, expected: 330n,
        });
    });

    it("rounds a split result per payout coin", () => {
        const oneCoin = payoutProjection(resolved("invalid"), [coin("1", "1", "660")]);
        const twoCoins = payoutProjection(resolved("invalid"), [coin("1", ""), coin("", "1", "330", 1)]);
        expect(oneCoin?.expected).toBe(1661n);
        expect(twoCoins?.expected).toBe(1660n);
    });

    it("shows a maximum while the vault has no recorded outcome", () => {
        const open = { ...market, vault: { ...market.vault, outcome: "yes" as const } };
        expect(payoutProjection(open, [coin("1", "")])?.expected).toBeNull();
        expect(payoutProjection(resolved(null), [coin("1", "")])?.expected).toBeNull();
    });

    it("returns null for missing terms, inconsistent asset IDs or invalid collateral", () => {
        expect(payoutProjection({ ...market, terms: null }, [coin("1", "")])).toBeNull();
        expect(payoutProjection({
            ...market, terms: { ...market.terms!, assets: { ctrl: "ctrl", yes: "yes", no: "yes" } },
        }, [coin("1", "")])).toBeNull();
        expect(payoutProjection({
            ...market, terms: { ...market.terms!, unitSats: "0" },
        }, [coin("1", "")])).toBeNull();
    });

    it("returns null for missing claims, duplicate outputs and unknown or repeated assets", () => {
        expect(payoutProjection(market, [])).toBeNull();
        expect(payoutProjection(market, [coin("", "")])).toBeNull();
        expect(payoutProjection(market, [coin("1", ""), coin("", "1")])).toBeNull();
        const valid = coin("1", "");
        for (const assetId of ["other", "ctrl", "yes"]) {
            const malformed = { ...valid, assets: [...valid.assets, { assetId, amount: "1" }] };
            expect(payoutProjection(market, [malformed])).toBeNull();
        }
    });

    it.each(["0", "-1", "1.5", "1e2", "0x10", " 12", "12\n", ""])("returns null for malformed amounts (%j)", amount => {
        expect(payoutProjection(market, [coin("1", "", amount)])).toBeNull();
        if (amount !== "") expect(payoutProjection(market, [coin(amount, "")])).toBeNull();
    });

    it("returns null for invalid outputs and outcome names", () => {
        expect(payoutProjection(market, [coin("1", "", "330", -1)])).toBeNull();
        expect(payoutProjection(market, [{ ...coin("1", ""), txid: "bad" }])).toBeNull();
        expect(payoutProjection(resolved("toString" as never), [coin("1", "")])).toBeNull();
    });
});