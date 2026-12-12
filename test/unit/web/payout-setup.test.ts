import { hex } from "@scure/base";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { claimBoxContract } from "../../../src/core/claimBox.js";
import type { ConfigJson, MarketJson } from "../../../src/shared/api.js";
import {
    canEnablePayout, confirmedDeposit, confirmPending, enableAutomaticPayout, ensureBox, logged, payoutReview, type Chain, type Session,
} from "../../../src/web/chain.js";
import { readLog } from "../../../src/web/txlog.js";
import { fundedMarket, offlineArk, p2tr } from "../core/offline.js";

const marketId = "ab".repeat(16);
const config = { network: "regtest", deploymentId: "local", autoClaim: true } as ConfigJson;
const market = {
    id: marketId, status: "open", vault: { phase: "open" },
    terms: { vaultVersion: 3, assets: { ctrl: "c", yes: "y", no: "n" } },
} as MarketJson;
const txid = "ca".repeat(32);
const deposit = { script: hex.encode(p2tr()), assets: [{ assetId: "y", amount: "2" }, { assetId: "n", amount: "1" }] };
const coin = {
    txid, vout: 0, script: deposit.script, value: 330,
    assets: [{ assetId: "n", amount: 1n }, { assetId: "y", amount: 2n }],
};
const reviewed = { yes: 2n, no: 1n, reuseReserve: true };
afterEach(() => vi.unstubAllGlobals());

describe("automatic payout review", () => {
    it("requires a funded v3 market awaiting its result and an enabled keeper", () => {
        expect(canEnablePayout(market, config)).toBe(true);
        expect(canEnablePayout({ ...market, status: "closed" }, config)).toBe(true);
        for (const status of ["activating", "halted", "hidden", "resolving", "resolved", "failed"] as const) {
            expect(canEnablePayout({ ...market, status }, config)).toBe(false);
        }
        expect(canEnablePayout({ ...market, vault: { ...market.vault, phase: "resolved" } }, config)).toBe(false);
        expect(canEnablePayout({ ...market, terms: null }, config)).toBe(false);
        for (const vaultVersion of [1, 2, undefined] as const) {
            expect(canEnablePayout({ ...market, terms: { ...market.terms!, vaultVersion } }, config)).toBe(false);
        }
        for (const autoClaim of [false, undefined]) expect(canEnablePayout(market, { ...config, autoClaim })).toBe(false);
    });

    it("quotes both sides once and reuses the wallet reserve only when all tokens leave", () => {
        const assets = new Map([["z", 0n], ["n", 1n], ["y", 2n]]);
        expect(payoutReview(assets, market)).toEqual(reviewed);
        assets.set("z", 1n);
        expect(payoutReview(assets, market)).toEqual({ ...reviewed, reuseReserve: false });
        assets.delete("y");
        expect(payoutReview(assets, market)).toEqual({ yes: 0n, no: 1n, reuseReserve: false });
        assets.delete("n");
        expect(payoutReview(assets, market)).toBeUndefined();
        expect(payoutReview(assets, { ...market, terms: null })).toBeUndefined();
    });

    it("checks the registered owner, destination, market and script against the wallet contract", async () => {
        const { ark } = await offlineArk();
        const terms = { ...fundedMarket(ark).terms, vaultVersion: 3 as const };
        const owner = { owner: p2tr().slice(2), ownerScript: p2tr() };
        const session = { pubkey: hex.encode(owner.owner), script: hex.encode(owner.ownerScript), party: { script: owner.ownerScript } } as Session;
        const script = claimBoxContract(ark, terms, owner).pkScript;
        const box = { marketId, owner: session.pubkey, ownerScript: session.script, script: hex.encode(script) };
        const respond = vi.fn(async () => Response.json(box));
        vi.stubGlobal("fetch", respond);
        expect(await ensureBox({ ark } as Chain, session, market, terms)).toEqual(script);
        for (const field of Object.keys(box)) {
            respond.mockResolvedValueOnce(Response.json({ ...box, [field]: "different" }));
            await expect(ensureBox({ ark } as Chain, session, market, terms)).rejects.toThrow("does not match");
        }
    });
});

describe("automatic payout confirmation", () => {
    const getVtxos = vi.fn();
    const chain = { ctx: { indexer: { getVtxos } } } as unknown as Chain;
    const owner = { script: hex.encode(p2tr()), identity: { xOnlyPublicKey: async () => p2tr().slice(2) } } as unknown as Session;
    const entry = { kind: "autopay", label: "Enable automatic payout", marketId, deposit } as const;

    beforeEach(() => {
        getVtxos.mockReset().mockResolvedValue({ vtxos: [coin] });
        const storage = new Map<string, string>();
        vi.stubGlobal("localStorage", {
            getItem: (key: string) => storage.get(key) ?? null,
            setItem: (key: string, value: string) => storage.set(key, value),
        });
    });

    it("requires one exact indexed output with the reviewed shares and deposit, even after it was spent", async () => {
        for (const vtxos of [
            [], [coin, coin], [{ ...coin, vout: 1 }], [{ ...coin, txid: "other" }], [{ ...coin, script: "other" }],
            [{ ...coin, value: 331 }], [{ ...coin, assets: [] }], [{ ...coin, assets: coin.assets.slice(1) }],
            [{ ...coin, assets: [...coin.assets, { assetId: "z", amount: 1n }] }],
            [{ ...coin, assets: coin.assets.map(a => ({ ...a, amount: 1n })) }],
        ]) {
            getVtxos.mockResolvedValueOnce({ vtxos });
            expect(await confirmedDeposit(chain.ctx, { txid, deposit })).toBe(false);
        }
        const duplicate = { ...deposit, assets: [deposit.assets[0]!, deposit.assets[0]!] };
        expect(await confirmedDeposit(chain.ctx, { txid, deposit: duplicate })).toBe(false);
        getVtxos.mockResolvedValueOnce({ vtxos: [{ ...coin, isSpent: true }] });
        expect(await confirmedDeposit(chain.ctx, { txid, deposit })).toBe(true);
        expect(getVtxos).toHaveBeenLastCalledWith({ outpoints: [{ txid, vout: 0 }] });
    });

    it("blocks resubmission while the original transfer is unresolved and confirms after an indexer delay", async () => {
        const fetch = vi.fn();
        vi.stubGlobal("fetch", fetch);
        await expect(logged(chain, owner, entry, async ctx => {
            await ctx.beforeSubmit!({ txid, inputs: [] });
            expect(readLog(owner.script)[0]).toMatchObject({ status: "submitting", txid, deposit });
            throw new Error("reply lost");
        })).rejects.toThrow("reply lost");
        getVtxos.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ vtxos: [] });
        expect(await confirmPending(chain, owner)).toBe(false);
        expect(await confirmPending(chain, owner)).toBe(false);
        expect(readLog(owner.script)[0]?.status).toBe("uncertain");
        await expect(enableAutomaticPayout(chain, owner, config, market, reviewed, vi.fn())).rejects.toThrow("previous transfer");
        expect(await confirmPending(chain, owner)).toBe(true);
        expect(readLog(owner.script)).toMatchObject([{ status: "confirmed", deposit, txid }]);
        expect(fetch).not.toHaveBeenCalled();
    });

    it("preserves confirmation from another tab after a late submission error", async () => {
        await expect(logged(chain, owner, entry, async ctx => {
            await ctx.beforeSubmit!({ txid, inputs: [] });
            await confirmPending(chain, owner);
            throw new Error("late error");
        })).rejects.toThrow("late error");
        expect(readLog(owner.script)[0]?.status).toBe("confirmed");
    });

    it("rechecks the market and worker before registering or signing", async () => {
        const fetch = vi.fn();
        vi.stubGlobal("fetch", fetch);
        for (const [latest, settings] of [
            [{ ...market, status: "resolved" }, config], [{ ...market, id: "another" }, config],
            [market, { ...config, autoClaim: false }], [market, { ...config, deploymentId: "another" }],
        ]) {
            fetch.mockResolvedValueOnce(Response.json(latest)).mockResolvedValueOnce(Response.json(settings));
            await expect(enableAutomaticPayout(chain, owner, config, market, reviewed, vi.fn())).rejects.toThrow("market changed");
            expect(fetch).toHaveBeenCalledTimes(2);
            fetch.mockClear();
        }
        expect(readLog(owner.script)).toHaveLength(0);
    });
});
