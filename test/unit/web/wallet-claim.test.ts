import { describe, expect, it } from "vitest";
import { redeemAll, type Ctx, type Party } from "../../../src/core/actions.js";
import { assetIdOf } from "../../../src/core/assets.js";
import type { MarketJson } from "../../../src/shared/api.js";
import { walletClaim } from "../../../src/web/walletClaim.js";
import { fundedMarket, offlineArk } from "../core/offline.js";

const issuance = "ab".repeat(32);
const shares = { ctrl: assetIdOf(issuance, 0), yes: assetIdOf(issuance, 1), no: assetIdOf(issuance, 2) };
const terms = { assets: shares, unitSats: "1001" } as NonNullable<MarketJson["terms"]>;
const unrelated = assetIdOf("cd".repeat(32), 1);
const direct = (yes: bigint, no: bigint) => new Map([[shares.yes, yes], [shares.no, no], [unrelated, 7n]]);
const settled = (outcome: MarketJson["vault"]["outcome"]) => ({
    terms, vault: { phase: "resolved", outcome, valueSats: null, outpoint: null, expiresAt: null } as const,
});

describe("direct wallet claims", () => {
    it.each([
        ["yes", 2002n],
        ["no", 3003n],
    ] as const)("uses the %s payout and reports both wallet holdings", (outcome, payout) => {
        expect(walletClaim(settled(outcome), direct(2n, 3n))).toEqual({ yes: 2n, no: 3n, outcome, payout });
    });

    it("rounds a 50/50 split after combining both sides in one redemption", () => {
        const market = settled("invalid");
        const both = walletClaim(market, direct(1n, 1n));
        expect(both).toEqual({ yes: 1n, no: 1n, outcome: "invalid", payout: 1001n });
        expect(walletClaim(market, direct(1n, 0n))?.payout).toBe(500n);
        expect(walletClaim(market, direct(0n, 1n))?.payout).toBe(500n);
    });

    it("retains a zero-sat claim for losing shares", () => {
        expect(walletClaim(settled("yes"), new Map([[shares.no, 4n]]))).toEqual({
            yes: 0n, no: 4n, outcome: "yes", payout: 0n,
        });
    });

    it("returns null without directly held market shares", () => {
        const market = settled("yes");
        expect(walletClaim(market, undefined)).toBeNull();
        expect(walletClaim(market, new Map())).toBeNull();
        expect(walletClaim(market, direct(0n, 0n))).toBeNull();
        expect(walletClaim(market, new Map([[shares.ctrl, 1n], [unrelated, 1n]]))).toBeNull();
    });

    it("requires a settled vault with a recognized outcome and market terms", () => {
        const market = settled("no");
        const balances = direct(2n, 3n);
        expect(walletClaim({ ...market, terms: null }, balances)).toBeNull();
        expect(walletClaim({ ...market, vault: { ...market.vault, phase: "open" } }, balances)).toBeNull();
        expect(walletClaim(settled(null), balances)).toBeNull();
        expect(walletClaim(settled("constructor" as never), balances)).toBeNull();
        expect(walletClaim(settled(["yes"] as never), balances)).toBeNull();
    });

    it.each(["", "0", "-1", "1.5", "1e2", "0x10", " 12", "12\n", 12])("rejects malformed or nonpositive collateral %j", unitSats => {
        expect(walletClaim({ ...settled("yes"), terms: { ...terms, unitSats: unitSats as string } }, direct(1n, 1n))).toBeNull();
    });

    it("rejects duplicate or mismatched asset IDs", () => {
        const market = settled("yes");
        for (const assets of [
            { ...shares, no: shares.yes },
            { ...shares, ctrl: shares.no },
            { ...shares, ctrl: "missing" },
            { ...shares, no: unrelated },
            { ...shares, yes: shares.no, no: shares.yes },
        ]) {
            expect(walletClaim({ ...market, terms: { ...terms, assets } }, direct(1n, 1n))).toBeNull();
        }
    });

    it("rejects negative or malformed wallet balances even when the winning side has shares", () => {
        expect(walletClaim(settled("yes"), direct(2n, -1n))).toBeNull();
        expect(walletClaim(settled("yes"), direct(2n, 1 as unknown as bigint))).toBeNull();
    });
});

describe("payout review", () => {
    it.each([[1n, 0n], [0n, 1n], [2n, 0n]])("stops before signing if the reviewed balances changed from %s and %s", async (yes, no) => {
        const { ark } = await offlineArk();
        const { terms } = fundedMarket(ark);
        const vault = { txid: "cd".repeat(32), vout: 0, value: 2330, assets: [{ assetId: terms.assets.ctrl, amount: 1n }] };
        const ctx = { ark, indexer: { getVtxos: async () => ({ vtxos: [vault] }) } } as unknown as Ctx;
        const party = {
            coins: async () => [{ assets: [{ assetId: terms.assets.yes, amount: 1n }, { assetId: terms.assets.no, amount: 1n }] }],
        } as unknown as Party;

        await expect(redeemAll(ctx, party, terms, "yes", { yes, no })).rejects.toThrow("Your shares changed");
    });
});
