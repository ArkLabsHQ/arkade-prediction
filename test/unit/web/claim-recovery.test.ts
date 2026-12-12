import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { manualReceipt } from "../../../src/core/manualReceipt.js";
import type { ConfigJson, MarketJson } from "../../../src/shared/api.js";
import { confirmPending, logged, type Chain, type Session } from "../../../src/web/chain.js";
import { checkManualClaim, confirmedClaims, missingClaimDetails, pausedClaim, setClaimPaused, withClaimLock } from "../../../src/web/claimRecovery.js";
import { addLog, readLog, updateLog } from "../../../src/web/txlog.js";
import { verifiedTerms } from "../../../src/web/verify.js";

vi.mock("../../../src/core/manualReceipt.js", () => ({ manualReceipt: vi.fn() }));
vi.mock("../../../src/web/verify.js", () => ({ verifiedTerms: vi.fn() }));

const config = { network: "regtest", deploymentId: "local" } as ConfigJson;
const marketId = "ab".repeat(16);
const market = { id: marketId, vault: { phase: "resolved", outcome: "yes" } } as MarketJson;
const txid = "dc".repeat(32);
const owner = { script: "5120" + "12".repeat(32) } as Session;
const chain = { ctx: { indexer: { getVtxos: vi.fn() } } } as unknown as Chain;
const action = { kind: "redeem", label: "Collect winnings", marketId, outcome: "yes" } as const;
const proof = { txid, payout: 1000n, yes: 1n, no: 2n };
const terms = {} as Awaited<ReturnType<typeof verifiedTerms>>;
const entry = () => readLog(owner.script)[0]!;
const confirm = () => confirmPending(chain, owner, config);
const request = vi.fn();

beforeEach(() => {
    vi.resetAllMocks();
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => store.set(key, value),
    });
    vi.stubGlobal("fetch", request.mockImplementation(async () => Response.json(market)));
    vi.mocked(verifiedTerms).mockResolvedValue(terms);
    vi.mocked(manualReceipt).mockResolvedValue(proof);
});
afterEach(() => vi.unstubAllGlobals());

describe("manual claim recovery", () => {
    it("reconciles an interrupted reply only after the exact wallet receipt is available", async () => {
        await expect(logged(chain, owner, action, async ctx => {
            await ctx.beforeSubmit!({ txid, inputs: [] });
            throw new Error("reply lost");
        })).rejects.toThrow("reply lost");
        expect(entry()).toMatchObject({ status: "uncertain", txid });
        vi.mocked(manualReceipt).mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("offline"))
            .mockResolvedValueOnce({ ...proof, txid: "ff".repeat(32) });
        for (let attempt = 0; attempt < 3; attempt++) {
            expect(await confirm()).toBe(false);
            expect(entry().status).toBe("uncertain");
            expect(entry().sats).toBeUndefined();
        }
        expect(await confirm()).toBe(true);
        expect(manualReceipt).toHaveBeenLastCalledWith(chain, terms, "yes", owner.script, txid);
        expect(entry()).toMatchObject({ status: "confirmed", txid, qty: "3", sats: "1000", redemption: { yes: "1", no: "2" } });
        expect(entry().error).toBeUndefined();
        expect(await confirm()).toBe(false);
        expect(manualReceipt).toHaveBeenCalledTimes(4);
        expect(chain.ctx.indexer.getVtxos).not.toHaveBeenCalled();
        for (const [url, opts] of request.mock.calls) {
            expect(url).toBe("/api/markets/" + marketId);
            expect(opts.method).toBe("GET");
        }
    });

    it("recovers a legacy confirmed entry with missing amounts and preserves real zero payouts", async () => {
        addLog(owner.script, { ...action, txid, status: "confirmed" });
        expect(missingClaimDetails(entry())).toBe(true);
        vi.mocked(manualReceipt).mockResolvedValueOnce({ txid, payout: 0n, yes: 0n, no: 2n });
        expect(await confirm()).toBe(true);
        expect(entry()).toMatchObject({ status: "confirmed", sats: "0", qty: "2" });
        expect(missingClaimDetails(entry())).toBe(false);
        expect(await confirm()).toBe(false);
    });

    it("keeps historical receipts intact unless the user explicitly rechecks them", async () => {
        addLog(owner.script, { ...action, txid, status: "confirmed", qty: "3", sats: "1000" });
        expect(await confirm()).toBe(false);
        expect(request).not.toHaveBeenCalled();
        expect(await checkManualClaim(chain, config, owner.script, entry())).toBe(true);
        expect(entry().redemption).toEqual({ yes: "1", no: "2" });
    });

    it("never confirms against a different, unresolved or unaudited market", async () => {
        addLog(owner.script, { ...action, txid, status: "accepted" });
        for (const response of [{ ...market, id: "another" }, { ...market, vault: { phase: "open" } },
            { ...market, vault: { phase: "resolved", outcome: "no" } }]) {
            request.mockResolvedValueOnce(Response.json(response));
            expect(await confirm()).toBe(false);
        }
        vi.mocked(verifiedTerms).mockRejectedValueOnce(new Error("binding mismatch"));
        expect(await confirm()).toBe(false);
        expect(manualReceipt).not.toHaveBeenCalled();
        expect(entry().status).toBe("accepted");
    });

    it.each(["reply", "error"])("ignores a late submission %s after another tab confirmed", async result => {
        const run = logged(chain, owner, action, async ctx => {
            await ctx.beforeSubmit!({ txid, inputs: [] });
            expect(await confirm()).toBe(true);
            if (result === "error") throw new Error("late error");
            return { txid };
        });
        if (result === "reply") await run;
        else await expect(run).rejects.toThrow("late error");
        expect(entry()).toMatchObject({ status: "confirmed", qty: "3", sats: "1000" });
    });

    it("resumes checks for the original transaction and never pauses a confirmed receipt", async () => {
        addLog(owner.script, { ...action, txid, status: "submitting" });
        const saved = entry();
        expect(setClaimPaused(owner.script, saved, true)).toBe(true);
        expect(pausedClaim(entry())).toBe(true);
        expect(await confirm()).toBe(false);
        expect(manualReceipt).not.toHaveBeenCalled();
        expect(setClaimPaused(owner.script, { ...saved, txid: "ff".repeat(32) }, false)).toBe(false);
        expect(setClaimPaused(owner.script, saved, false)).toBe(true);
        expect(await confirm()).toBe(true);
        expect(entry()).toMatchObject({ status: "confirmed", txid, sats: "1000" });
        expect(setClaimPaused(owner.script, saved, true)).toBe(false);
        expect(setClaimPaused(owner.script, saved, false)).toBe(false);
    });

    it("keeps checking an accepted claim despite stale controls in another tab", () => {
        const id = addLog(owner.script, { ...action, txid, status: "submitting" });
        const saved = entry();
        updateLog(owner.script, id, { status: "accepted" });
        expect(setClaimPaused(owner.script, saved, true)).toBe(false);
        expect(entry().status).toBe("accepted");
    });

    it("leaves an entry changed by another tab alone while checking the indexer", async () => {
        const id = addLog(owner.script, { ...action, txid, status: "submitting" });
        vi.mocked(manualReceipt).mockImplementationOnce(async () => {
            updateLog(owner.script, id, { status: "dismissed" });
            return proof;
        });
        expect(await confirm()).toBe(false);
        expect(entry().status).toBe("dismissed");
    });
});

describe("simultaneous wallet claims", () => {
    it("keeps a second claim out while a submission is running, then permits a later review", async () => {
        vi.stubGlobal("navigator", {});
        let release!: () => void;
        const submitted = withClaimLock(owner.script, marketId, () => new Promise<void>(resolve => { release = resolve; }));
        const second = vi.fn(async () => txid);
        await expect(withClaimLock(owner.script, marketId, second)).rejects.toThrow("already collecting");
        expect(second).not.toHaveBeenCalled();
        release();
        await submitted;
        await expect(withClaimLock(owner.script, marketId, second)).resolves.toBe(txid);
    });

    it("rechecks the wallet log after taking the cross-tab lock", async () => {
        const submit = vi.fn();
        const lock = vi.fn(async (_key, _options, cb) => {
            addLog(owner.script, { ...action, txid, status: "uncertain" });
            return cb({});
        });
        vi.stubGlobal("navigator", { locks: { request: lock } });
        await expect(withClaimLock(owner.script, marketId, submit)).rejects.toThrow("original claim");
        expect(lock).toHaveBeenCalledExactlyOnceWith("apm.redeem." + owner.script + "." + marketId,
            { ifAvailable: true }, expect.any(Function));
        lock.mockImplementationOnce(async (_key, _options, cb) => cb(null));
        await expect(withClaimLock(owner.script, marketId, submit)).rejects.toThrow("already collecting");
        expect(submit).not.toHaveBeenCalled();
    });

    it("counts a transaction only once, preferring the verified receipt over older copies", () => {
        const confirmed = { ...action, status: "confirmed", txid } as const;
        const proofId = addLog(owner.script, { ...confirmed, sats: "1000", qty: "1", redemption: { yes: "1", no: "0" } });
        addLog(owner.script, { ...confirmed, sats: "1000", qty: "1" });
        addLog(owner.script, confirmed);
        addLog(owner.script, { ...confirmed, status: "uncertain" });
        expect(confirmedClaims(readLog(owner.script))).toMatchObject([{ id: proofId, sats: "1000" }]);
    });
});
