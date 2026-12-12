import { describe, expect, it } from "vitest";
import { assetIdOf } from "../../../src/core/assets.js";
import type { MarketJson } from "../../../src/shared/api.js";
import { marketActions, type SavedResult } from "../../../src/web/portfolioActions.js";

const key = "ef".repeat(32);
const close = 1_900_000_000_000;
const timeout = close + 120_000;
const keys = new Set([key]);
const assets = (txid: string) => ({ ctrl: assetIdOf(txid, 0), yes: assetIdOf(txid, 1), no: assetIdOf(txid, 2) });
const shares = assets("ab".repeat(32));

function custom(status: MarketJson["status"] = "open", id = "first", deadline = close) {
    return {
        id, status, kind: "custom", closeAt: new Date(deadline).toISOString(),
        oracle: { policy: "external-key" }, resolution: { certificate: null, status: "pending" },
        terms: { assets: shares, oracleKeys: [key, key, key], unitSats: "1001", closeAtUnix: String(deadline / 1000),
            timeoutAtUnix: String((deadline + 120_000) / 1000) },
        vault: { phase: "open", outcome: null },
    } as MarketJson;
}

function settled(outcome: NonNullable<MarketJson["vault"]["outcome"]> = "yes") {
    const m = custom("resolved");
    m.vault = { ...m.vault, phase: "resolved", outcome };
    return m;
}

const kinds = (m: MarketJson, now = close) => marketActions([m], now, keys, new Map()).map(a => a.kind);

describe("Portfolio market actions", () => {
    it("waits for the server to confirm the close before requesting a decision", () => {
        const m = custom();
        expect(kinds(m, close - 1)).toEqual(["upcoming"]);
        expect(kinds(m)).toEqual(["closing"]);
        m.status = "closed";
        expect(kinds(m, close - 1)).toEqual(["upcoming"]);
        expect(kinds(m)).toEqual(["result"]);
        expect(kinds(m, timeout - 1)).toEqual(["result"]);
        expect(kinds(m, timeout)).toEqual(["fallback"]);
        m.terms!.timeoutAtUnix = "0";
        expect(kinds(m, timeout)).toEqual(["result"]);
    });

    it("includes the original resolver key even without a position", () => {
        const m = custom("closed");
        const wallet = new Set(["01".repeat(32)]);
        expect(marketActions([m], close, wallet, new Map())).toEqual([]);
        wallet.add(key);
        expect(marketActions([m], close, wallet, new Map())).toMatchObject([{ kind: "result" }]);
    });

    it("skips inactive markets, incompatible oracles and inconsistent deadlines", () => {
        for (const status of ["activating", "hidden", "failed"] as const) expect(kinds(custom(status))).toEqual([]);
        const m = custom("closed");
        expect(kinds({ ...m, terms: null })).toEqual([]);
        expect(kinds({ ...m, kind: "polymarket" })).toEqual([]);
        expect(kinds({ ...m, oracle: { ...m.oracle, policy: "dev-oracle" } })).toEqual([]);
        expect(kinds({ ...m, closeAt: "invalid" })).toEqual([]);
        expect(kinds({ ...m, closeAt: new Date(close - 1000).toISOString() })).toEqual([]);
    });

    it("shows delivery or settlement progress without requesting a second signature", () => {
        const m = custom("closed");
        const certificate = { signer: key, signature: "original", outcome: "yes" } as const;
        const saved = new Map<string, SavedResult>([[m.id, { status: "signed", certificate }]]);
        expect(marketActions([m], close, keys, saved)).toMatchObject([{ kind: "delivery" }]);
        expect(marketActions([settled()], close, keys, saved)).toMatchObject([{ kind: "delivery" }]);
        saved.set(m.id, { status: "delivered", certificate });
        expect(marketActions([m], close, keys, saved)).toMatchObject([{ kind: "settling" }]);
        expect(marketActions([settled()], close, keys, saved)).toEqual([]);
        expect(kinds(custom("resolving"))).toEqual(["settling"]);
        m.resolution.status = "certified";
        expect(kinds(m)).toEqual(["settling"]);
        m.resolution.certificate = certificate as NonNullable<MarketJson["resolution"]["certificate"]>;
        saved.set(m.id, { status: "signed", certificate });
        expect(marketActions([m], close, keys, saved)).toMatchObject([{ kind: "settling" }]);
    });

    it("flags conflicting results instead of promising delivery or another signature", () => {
        const m = custom("closed");
        const certificate = { signer: key, signature: "original", outcome: "yes" } as const;
        const saved = new Map<string, SavedResult>([[m.id, { status: "signed", certificate }]]);
        expect(marketActions([settled("no")], close, keys, saved)).toMatchObject([{ kind: "conflict" }]);
        m.resolution.certificate = { ...certificate, signature: "different" } as NonNullable<MarketJson["resolution"]["certificate"]>;
        expect(marketActions([m], close, keys, saved)).toMatchObject([{ kind: "conflict" }]);
        m.resolution.status = "conflicting-certificates";
        expect(kinds(m)).toEqual(["conflict"]);
    });

    it("only calls out positive payouts from directly held shares, once per market", () => {
        const wallet = new Map([[shares.yes, 1n], [shares.no, 1n]]);
        expect(marketActions([settled("invalid")], close, new Set(), new Map(), wallet)).toMatchObject([
            { kind: "payout", claim: { yes: 1n, no: 1n, payout: 1001n } },
        ]);
        expect(marketActions([settled()], close, keys, new Map(), new Map([[shares.no, 1n]]))).toEqual([]);
        expect(marketActions([settled()], close, keys, new Map(), new Map())).toEqual([]);
        expect(kinds(settled())).toEqual([]);
    });

    it("prioritizes decisions by deadline, then payouts by value, then schedules", () => {
        const small = settled();
        const large = settled();
        large.id = "second";
        large.terms!.assets = assets("cd".repeat(32));
        const wallet = new Map([[shares.yes, 1n], [large.terms!.assets.yes, 2n]]);
        const list = [custom("open", "later", close + 2000), small, custom("closed", "due"),
            large, custom("closed", "urgent", close - 1000), custom("open", "soon", close + 1000)];
        expect(marketActions(list, close, keys, new Map(), wallet).map(a => a.market.id))
            .toEqual(["urgent", "due", "second", "first", "soon", "later"]);
    });
});
