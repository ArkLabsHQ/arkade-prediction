import { afterEach, describe, expect, it, vi } from "vitest";
import type { Ctx } from "../../../src/core/actions.js";
import type { ConfigJson } from "../../../src/shared/api.js";
import type { Chain, Session } from "../../../src/web/chain.js";
import { readDraft, runCreate, type CreateDraft } from "../../../src/web/creation.js";
import { canList, finishSubmission, pendingStep, trackSubmission, type Submission } from "../../../src/web/creationRecovery.js";
import type { LogEntry } from "../../../src/web/txlog.js";

const marketId = "aa".repeat(16);
const genesisTxid = "bb".repeat(32);
const vaultTxid = "cc".repeat(32);
const draft: CreateDraft = {
    marketId, network: "regtest", deploymentId: "demo", vaultVersion: 3,
    unitSats: "1000", exitDelaySeconds: "172800", oracleKey: "ab".repeat(32),
    definition: {
        question: "Will Aurora win?", outcomes: ["Aurora", "Boreal"], category: null,
        rules: "Use the official result.", closeAtUnix: "4000000000", timeoutAtUnix: "4000000999",
    },
};
const entry = (kind: "genesis" | "vault", txid: string): LogEntry => ({
    kind, marketId, txid, status: "confirmed", label: kind, id: kind, at: "2026-01-01",
});
const checkpoints = ["first signed checkpoint", "second signed checkpoint"];

async function wallet() {
    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    return { script: "5120" + "ef".repeat(32), keystore: { key } } as unknown as Session;
}

async function interrupted() {
    const session = await wallet();
    const issued = { ...draft, genesisTxid };
    const saved: Submission[] = [];
    const submit = vi.fn();
    const ctx = trackSubmission({ beforeSubmit: submit } as unknown as Ctx, session, issued, "vault", p => saved.push(p));
    const input = { txid: vaultTxid, inputs: [genesisTxid + ":0"] };
    await ctx.beforeSubmit!(input);
    await ctx.beforeFinalize!({ txid: vaultTxid, checkpoints });
    const pending = JSON.parse(JSON.stringify(saved[1])) as Submission;
    const finalizeTx = vi.fn();
    const getVtxos = vi.fn(async () => ({ vtxos: [] as { txid: string; vout: number }[] }));
    const chain = { indexer: { getVtxos }, arkProvider: { finalizeTx } } as unknown as Chain;
    return { session, issued, saved, submit, pending, input, chain, finalizeTx, getVtxos };
}

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe("interrupted market setup", () => {
    it("recovers both steps in order from older wallet activity even after confirmation", () => {
        const log = [entry("vault", vaultTxid), entry("genesis", genesisTxid)];
        expect(pendingStep(draft, log)).toEqual({ kind: "genesis", txid: genesisTxid });
        expect(pendingStep({ ...draft, genesisTxid }, log)).toEqual({ kind: "vault", txid: vaultTxid });
        expect(pendingStep({ ...draft, genesisTxid, vaultTxid }, log)).toBeUndefined();
        expect(pendingStep(draft, log.map(e => ({ ...e, marketId: "other" })))).toBeUndefined();
    });

    it("stops on missing, inconsistent, or competing transaction IDs", () => {
        expect(() => pendingStep(draft, [entry("vault", vaultTxid)])).toThrow(/missing/);
        expect(() => pendingStep({ ...draft, genesisTxid }, [entry("genesis", vaultTxid)])).toThrow(/Conflicting/);
        expect(() => pendingStep({ ...draft, pending: { kind: "vault", txid: vaultTxid } }, [])).toThrow(/inconsistent/);
        expect(() => pendingStep({ ...draft, pending: { kind: "genesis", txid: "broken" } }, [])).toThrow(/Conflicting/);
    });

    it("records the original ID, seals signed checkpoints and finalizes only those checkpoints", async () => {
        const { session, issued, saved, submit, pending, input, chain, finalizeTx } = await interrupted();
        expect(submit).toHaveBeenCalledWith(input);
        expect(saved[0]).toEqual({ kind: "vault", txid: vaultTxid });
        expect(pending.sealed?.ciphertext).toBeTruthy();
        expect(JSON.stringify(saved)).not.toContain("signed checkpoint");
        const restored = { ...issued, pending };
        expect(pendingStep(restored, [entry("vault", vaultTxid)])).toEqual(pending);
        await finishSubmission(chain, session, restored, pending);
        expect(finalizeTx).toHaveBeenCalledExactlyOnceWith(vaultTxid, checkpoints);
    });

    it("requires the same wallet, deployment, terms and transaction for replay", async () => {
        const { session, issued, pending, chain, finalizeTx } = await interrupted();
        for (const change of [{ deploymentId: "other" }, { unitSats: "2000" }, { marketId: "other" }]) {
            await expect(finishSubmission(chain, session, { ...issued, ...change }, pending)).rejects.toThrow(/unchanged/);
        }
        for (const s of [await wallet(), { ...session, script: "other" }]) {
            await expect(finishSubmission(chain, s, issued, pending)).rejects.toThrow(/unchanged/);
        }
        await expect(finishSubmission(chain, session, issued, { ...pending, txid: genesisTxid })).rejects.toThrow(/unchanged/);
        await expect(finishSubmission(chain, session, issued, { ...pending, sealed: undefined })).rejects.toThrow(/unconfirmed/);
        expect(finalizeTx).not.toHaveBeenCalled();
    });

    it("checks output zero after an interrupted finalization response", async () => {
        const { session, issued, pending, chain, finalizeTx, getVtxos } = await interrupted();
        getVtxos.mockResolvedValueOnce({ vtxos: [{ txid: vaultTxid, vout: 1 }] })
            .mockResolvedValueOnce({ vtxos: [{ txid: vaultTxid, vout: 0 }] });
        finalizeTx.mockRejectedValueOnce(new Error("lost reply"));
        await finishSubmission(chain, session, issued, pending);
        expect(finalizeTx).toHaveBeenCalledTimes(1);
        expect(getVtxos).toHaveBeenCalledTimes(2);
    });

    it("recognizes an already funded vault after close but never completes a late deposit", async () => {
        const { session, issued, pending, chain, finalizeTx, getVtxos } = await interrupted();
        const cutoff = Number(issued.definition.closeAtUnix) * 1000 - 60_000;
        expect(canList(issued, cutoff)).toBe(true);
        vi.useFakeTimers().setSystemTime(cutoff + 1);
        await expect(finishSubmission(chain, session, issued, pending)).rejects.toThrow(/too near/);
        getVtxos.mockResolvedValueOnce({ vtxos: [{ txid: vaultTxid, vout: 0 }] });
        await finishSubmission(chain, session, issued, pending);
        expect(finalizeTx).not.toHaveBeenCalled();
    });

    it("requires the issuance output and time to publish before recording a new deposit", async () => {
        const record = vi.fn();
        const ctx = trackSubmission({} as Ctx, await wallet(), { ...draft, genesisTxid }, "vault", record);
        await expect(ctx.beforeSubmit!({ txid: vaultTxid, inputs: [genesisTxid + ":1"] })).rejects.toThrow(/original/);
        vi.useFakeTimers().setSystemTime(Number(draft.definition.closeAtUnix) * 1000);
        await expect(ctx.beforeSubmit!({ txid: vaultTxid, inputs: [genesisTxid + ":0"] })).rejects.toThrow(/too near/);
        expect(record).not.toHaveBeenCalled();
    });

    it("saves the signed record but stops if the deadline passes during submission", async () => {
        const record = vi.fn();
        const beforeFinalize = vi.fn();
        const ctx = trackSubmission({ beforeFinalize } as unknown as Ctx, await wallet(), { ...draft, genesisTxid }, "vault", record);
        await ctx.beforeSubmit!({ txid: vaultTxid, inputs: [genesisTxid + ":0"] });
        vi.useFakeTimers().setSystemTime(Number(draft.definition.closeAtUnix) * 1000);
        await expect(ctx.beforeFinalize!({ txid: vaultTxid, checkpoints })).rejects.toThrow(/too near/);
        expect(record.mock.calls[1]?.[0].sealed.ciphertext).toBeTruthy();
        expect(beforeFinalize).not.toHaveBeenCalled();
    });

    it("keeps an unreadable saved draft out of the funding form", () => {
        const getItem = vi.fn();
        vi.stubGlobal("localStorage", { getItem });
        for (const invalid of [false, { ...draft, oracleKey: {} },
            { ...draft, definition: { ...draft.definition, closeAtUnix: "999999999999999999" } }]) {
            getItem.mockReturnValue(JSON.stringify(invalid));
            expect(() => readDraft("owner")).toThrow(/Invalid/);
        }
    });

    it("never starts issuance on a page-load check or uses a changed draft", async () => {
        const session = await wallet();
        const config = { network: draft.network, deploymentId: draft.deploymentId } as ConfigJson;
        const getItem = vi.fn((key: string) => key.startsWith("apm.createDraft.") ? JSON.stringify(draft) : null);
        vi.stubGlobal("localStorage", { getItem });
        const check = () => runCreate({} as Chain, session, config, draft, true, vi.fn());
        await expect(check()).resolves.toBeNull();
        getItem.mockReturnValue(null);
        await expect(check()).rejects.toThrow(/changed/);
    });
});
