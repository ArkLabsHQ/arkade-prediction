import { hex } from "@scure/base";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assetIdOf } from "../../../src/core/assets.js";
import { offerContract } from "../../../src/core/offers.js";
import { offerTermsFromJson, type OfferTermsJson } from "../../../src/shared/api.js";
import { confirmPending, logged, type Chain, type Session } from "../../../src/web/chain.js";
import { reconcileOrder, returnUnlistedOrder } from "../../../src/web/orderListing.js";
import { addLog, readLog, updateLog } from "../../../src/web/txlog.js";
import { offlineArk, p2tr } from "../core/offline.js";

const marketId = "ab".repeat(16);
const txid = "cc".repeat(32);
const storage = new Map<string, string>();
let chain: Chain;
let owner: Session;
let terms: OfferTermsJson;
let script: string;

beforeEach(async () => {
    const { ark } = await offlineArk();
    owner = { script: hex.encode(p2tr()), pubkey: hex.encode(p2tr().slice(2)) } as Session;
    terms = {
        offerVersion: 3, side: "sell", maker: owner.pubkey, makerScript: owner.script, assetId: assetIdOf("aa".repeat(32), 1),
        priceSats: "500", minFill: "1", expiresAtUnix: "0", reserveSats: "330", exitDelaySeconds: "512",
    };
    script = hex.encode(offerContract(ark, offerTermsFromJson(terms)).pkScript);
    chain = { ark, ctx: { ark } } as Chain;
    storage.clear();
    vi.stubGlobal("localStorage", { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) });
});
afterEach(() => vi.unstubAllGlobals());

function funding({ autoList = true, buy = false, expiry = "0" } = {}) {
    terms = { ...terms, side: buy ? "buy" : "sell", expiresAtUnix: expiry };
    script = hex.encode(offerContract(chain.ark, offerTermsFromJson(terms)).pkScript);
    const post = { marketId, fundingTxid: txid, terms };
    const logId = addLog(owner.script, {
        kind: "post", label: "Order", marketId, outcome: "yes", qty: "2", status: autoList ? "submitting" : "unregistered", post, txid, autoList,
    });
    const coin = { txid, vout: 0, script, isSpent: false, value: buy ? 1330 : 330, assets: buy ? [] : [{ assetId: terms.assetId, amount: 2n }] };
    const vtxos = [coin];
    chain.indexer = { async getVtxos() { return { vtxos }; } } as unknown as Chain["indexer"];
    chain.ctx.indexer = chain.indexer;
    const listed = { id: txid + ":0", marketId, script, outcome: "yes", terms, status: "open" };
    const offers: (typeof listed)[] = [];
    const market = {
        id: marketId, terms: { assets: { yes: terms.assetId } }, status: "open", closeAt: new Date(Date.now() + 60_000).toISOString(),
        vault: { phase: "open" }, resolution: { status: "pending" },
    };
    const sent: unknown[] = [];
    const fetch = vi.fn(async (path: string, init: RequestInit) => {
        if (path === "/api/markets/" + marketId + "/offers") return Response.json({ offers });
        if (path === "/api/markets/" + marketId) return Response.json(market);
        if (path !== "/api/offers" || init.method !== "POST") throw new Error("Unexpected request");
        sent.push(JSON.parse(String(init.body)));
        return Response.json(listed);
    });
    vi.stubGlobal("fetch", fetch);
    return { logId, post, coin, vtxos, offers, listed, market, sent, fetch };
}

describe("interrupted order listing", () => {
    it("persists the listing request with its txid before handing funding to Arkade", async () => {
        let written;
        await expect(logged(chain, owner, {
            kind: "post", label: "Ask", marketId, outcome: "yes", qty: "1", listing: { marketId, terms },
        }, async ctx => {
            await ctx.beforeSubmit!({ txid, inputs: [] });
            written = JSON.parse(storage.get("apm.log." + owner.script)!)[0];
            throw new Error("tab interrupted");
        })).rejects.toThrow("tab interrupted");
        const post = { marketId, fundingTxid: txid, terms };
        expect(written).toMatchObject({ status: "submitting", txid, post });
        expect(readLog(owner.script)[0]).toMatchObject({ status: "uncertain", post });
    });

    it.each([false, true])("keeps a second tab's confirmed listing when funding responds late (error %s)", async failed => {
        const result = logged(chain, owner, {
            kind: "post", label: "Ask", marketId, outcome: "yes", qty: "1", listing: { marketId, terms },
        }, async ctx => {
            await ctx.beforeSubmit!({ txid, inputs: [] });
            const entry = readLog(owner.script)[0]!;
            updateLog(owner.script, entry.id, { post: undefined, autoList: undefined, status: "confirmed" });
            if (failed) throw new Error("reply lost");
            return { txid };
        });
        if (failed) await expect(result).rejects.toThrow("reply lost");
        else await result;
        expect(readLog(owner.script)[0]?.status).toBe("confirmed");
    });

    it.each([false, true])("checks order history for legacy deposits with no terms (found %s)", async known => {
        const { logId, sent, offers, listed } = funding();
        updateLog(owner.script, logId, { post: undefined, autoList: undefined, status: "accepted" });
        offers.push({ ...listed, id: "dd".repeat(32) + ":0" });
        if (known) offers.push(listed);
        await confirmPending(chain, owner);
        expect(readLog(owner.script)[0]?.status).toBe(known ? "confirmed" : "unregistered");
        expect(sent).toEqual([]);
    });

    it.each([false, true])("recovers the exact indexed funding only once across overlapping checks (buy %s)", async buy => {
        const { post, sent } = funding({ buy });
        await Promise.all([confirmPending(chain, owner), confirmPending(chain, owner)]);
        await confirmPending(chain, owner);
        expect(sent).toEqual([post]);
        expect(readLog(owner.script)[0]?.status).toBe("confirmed");
    });

    it("recognizes an already filled listing even if its original coin was spent", async () => {
        const { sent, listed, offers, coin } = funding();
        offers.push({ ...listed, status: "filled" });
        coin.isSpent = true;
        expect(await confirmPending(chain, owner)).toBe(true);
        expect(sent).toEqual([]);
    });

    it("keeps an unavailable deposit pending until the indexer has the right output", async () => {
        const { sent, coin } = funding();
        coin.vout = 1;
        expect(await confirmPending(chain, owner)).toBe(false);
        expect(readLog(owner.script)[0]).toMatchObject({ status: "submitting", autoList: true });
        expect(sent).toEqual([]);
        coin.vout = 0;
        expect(await confirmPending(chain, owner)).toBe(true);
        expect(sent).toHaveLength(1);
    });

    it.each(["spent", "script", "size", "sats", "expiry", "duplicate", "closed", "asset", "maker", "wrong reply"])(
        "does not post again or mark confirmed for %s", async problem => {
            const { coin, offers, listed, sent, market, logId, post } = funding({ expiry: problem === "expiry" ? "1" : "0" });
            if (problem === "spent") coin.isSpent = true;
            if (problem === "script") coin.script = owner.script;
            if (problem === "size") coin.assets[0]!.amount++;
            if (problem === "sats") coin.value++;
            if (problem === "duplicate") offers.push({ ...listed, id: "dd".repeat(32) + ":0" });
            if (problem === "closed") market.status = "closed";
            if (problem === "asset") market.terms.assets.yes = "other";
            if (problem === "maker") updateLog(owner.script, logId, { post: { ...post, terms: { ...terms, maker: "ab".repeat(32) } } });
            if (problem === "wrong reply") listed.id = "dd".repeat(32) + ":0";
            expect(await confirmPending(chain, owner)).toBe(false);
            expect(readLog(owner.script)[0]).toMatchObject({ status: "unregistered", autoList: false });
            expect(!!readLog(owner.script)[0]?.returnOnly).toBe(["closed", "expiry"].includes(problem));
            await confirmPending(chain, owner);
            expect(sent).toHaveLength(problem === "wrong reply" ? 1 : 0);
        },
    );

    it("keeps old manual retries opt-in and does not recreate a dismissed listing", async () => {
        const { logId, sent, post } = funding({ autoList: false });
        await confirmPending(chain, owner);
        expect(sent).toEqual([]);
        await reconcileOrder(chain, owner, logId, true);
        expect(sent).toEqual([post]);
        const next = funding();
        updateLog(owner.script, next.logId, { status: "dismissed" });
        await reconcileOrder(chain, owner, next.logId, true);
        expect(next.sent).toEqual([]);
    });

    it("blocks cancellation if the server already knows the original order or the deposit has moved", async () => {
        const { logId, offers, listed, coin } = funding({ autoList: false });
        offers.push(listed);
        await expect(returnUnlistedOrder(chain, owner, logId)).rejects.toThrow("was listed");
        offers.pop();
        coin.isSpent = true;
        await expect(returnUnlistedOrder(chain, owner, logId)).rejects.toThrow("no longer available");
    });

    it.each([false, true])("confirms a return only for this spend, recipient, assets and amount (buy %s)", async buy => {
        const { logId, coin, vtxos, sent } = funding({ autoList: false, buy });
        const returnTxid = "dc".repeat(32);
        updateLog(owner.script, logId, { returnTxid });
        await expect(returnUnlistedOrder(chain, owner, logId)).rejects.toThrow("no longer awaiting");
        const credit = { ...coin, txid: returnTxid, script: owner.script, value: coin.value + 1 };
        vtxos.push(credit);
        Object.assign(coin, { isSpent: true, arkTxId: returnTxid });
        await confirmPending(chain, owner);
        expect(readLog(owner.script)[0]?.status).toBe("unregistered");
        credit.value = coin.value;
        credit.script = script;
        await confirmPending(chain, owner);
        expect(readLog(owner.script)[0]?.status).toBe("unregistered");
        credit.script = owner.script;
        credit.assets = [{ assetId: terms.assetId, amount: 99n }];
        await confirmPending(chain, owner);
        expect(readLog(owner.script)[0]?.status).toBe("unregistered");
        credit.assets = coin.assets;
        Object.assign(coin, { arkTxId: "ee".repeat(32) });
        await confirmPending(chain, owner);
        expect(readLog(owner.script)[0]?.status).toBe("unregistered");
        Object.assign(coin, { arkTxId: returnTxid });
        await confirmPending(chain, owner);
        expect(readLog(owner.script)[0]).toMatchObject({ status: "cancelled", returnTxid });
        expect(sent).toEqual([]);
    });
});
