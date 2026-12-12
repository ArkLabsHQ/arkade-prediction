import { describe, expect, it } from "vitest";
import type { BoxJson, MarketJson } from "../../../src/shared/api.js";
import type { Session } from "../../../src/web/chain.js";
import { payoutProofKey, schedulePayoutCheck } from "../../../src/web/payoutHistory.js";

const session = { script: "alice", pubkey: "alice-key" } as Session;
const market = {
    id: "race", question: "Who wins?", outcomes: ["Aurora", "Boreal"],
    terms: { binding: "terms" }, vault: { phase: "resolved", outcome: "yes" },
    vaultTxid: "funding", genesisTxid: "genesis", oracle: { threshold: 1 },
} as MarketJson;
const box: BoxJson = {
    marketId: market.id, owner: session.pubkey, ownerScript: session.script, script: "deposit", status: "claimed", coins: [],
};
const key = (m = market, b = box, s = session) => payoutProofKey(s, m, b);

describe("automatic payout checks", () => {
    it("resets the receipt when the wallet, funded market, result or registered contract changes", () => {
        for (const change of [
            { id: "different" }, { question: "Reworded" }, { vaultTxid: "other" }, { genesisTxid: "other" },
            { outcomes: ["Boreal", "Aurora"] as [string, string] }, { terms: { ...market.terms!, binding: "changed" } },
            { oracle: { ...market.oracle, threshold: 2 } }, { vault: { ...market.vault, outcome: "no" as const } },
        ]) expect(key({ ...market, ...change })).not.toBe(key());
        for (const change of [{ owner: "bob-key" }, { ownerScript: "bob" }, { script: "other" }, { marketId: "other" }]) {
            expect(key(market, { ...box, ...change })).not.toBe(key());
        }
        expect(key(market, box, { ...session, script: "bob" })).not.toBe(key());
        expect(key(market, box, { ...session, pubkey: "bob-key" })).not.toBe(key());
    });

    it("refreshes for newly funded or spent deposits without restarting for reordered coins or volume ticks", () => {
        const coin = { txid: "f".repeat(64), vout: 0, assets: [], valueSats: "330" };
        const coins = [coin, { ...coin, vout: 1 }];
        const first = key(market, { ...box, coins });
        expect(first).not.toBe(key());
        expect(first).not.toBe(key(market, { ...box, coins: [coin] }));
        expect(first).toBe(key({ ...market, stats: { ...market.stats, volumeSats: "100" } }, { ...box, coins: [...coins].reverse() }));
        expect(key(market, { ...box, status: "watching" })).not.toBe(key());
    });

    it("processes at most two markets concurrently and releases the next check even after an error", async () => {
        const started: number[] = [];
        let release!: () => void;
        const barrier = new Promise<void>(resolve => { release = resolve; });
        const jobs = Array.from({ length: 5 }, (_, i) => schedulePayoutCheck(async () => {
            started.push(i);
            if (i === 0) throw new Error("indexer offline");
            await barrier;
        }));
        const done = Promise.allSettled(jobs);
        expect(started).toEqual([0, 1]);
        await Promise.resolve();
        await Promise.resolve();
        expect(started).toEqual([0, 1, 2]);
        release();
        expect((await done).map(r => r.status)).toEqual(["rejected", "fulfilled", "fulfilled", "fulfilled", "fulfilled"]);
        expect(started).toEqual([0, 1, 2, 3, 4]);
    });
});
