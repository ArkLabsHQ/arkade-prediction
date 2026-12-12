import { afterEach, describe, expect, it, vi } from "vitest";
import { BoxScanner, boxesByOwner, boxJson } from "../../../src/server/boxes.js";
import { reconcileSubmission } from "../../../src/server/keeper.js";
import { now, run } from "../../../src/server/db.js";
import { ASSETS, harness, inner, insertMarket, MAKER, P2TR, type Harness } from "./harness.js";

const owner = P2TR("aa");
const box = P2TR("bb");
const deposit = { script: box, txid: "11".repeat(32), vout: 2, value: 330, assets: [{ assetId: ASSETS.yes, amount: 1n }] };
const outpoint = deposit.txid + ":2";
const claim = "22".repeat(32);

let h: Harness;
afterEach(() => h.db.close());

function register(script: string, status = "watching") {
    run(h.db, "INSERT INTO boxes(script, market_id, owner, owner_script, status, created_at, updated_at) VALUES (?, 'm', ?, ?, ?, ?, ?)",
        script, MAKER, owner, status, now(), now());
}

function setup(status = "watching") {
    h = harness();
    insertMarket(h.db, { id: "m", status: "resolved", phase: "resolved" });
    run(h.db, "UPDATE markets SET vault_outcome = 'yes' WHERE id = 'm'");
    register(box, status);
    return h;
}

const enqueue = () => h.wf.enqueue("autoclaim:" + outpoint, "autoclaim", "m", { box, outpoint });
const current = () => boxJson(h.deps, boxesByOwner(h.db, owner)[0]!);

describe("automatic payout recovery", () => {
    it("shows a later deposit as live and plans a single payout for its new outpoint", async () => {
        setup("claimed");
        expect((await current()).status).toBe("claimed");
        h.fakes.vtxos = [deposit, { ...deposit, vout: 3, isSpent: true }, { ...deposit, vout: 4, assets: [] }];
        expect(await current()).toMatchObject({ status: "watching", coins: [{ vout: 2 }, { vout: 4 }] });
        await inner(h.keeper).plan();
        await inner(h.keeper).plan();
        expect(h.wf.due(10).filter(w => w.kind === "autoclaim").map(w => w.id)).toEqual(["autoclaim:" + outpoint]);
    });

    it("bounds indexer requests, rotates paid addresses and keeps funded boxes in later passes", async () => {
        setup("claimed");
        for (let n = 0; n < 110; n++) register("5120" + n.toString(16).padStart(64, "0"), "claimed");
        register(P2TR("ff"));
        h.fakes.vtxos = [deposit];
        const reads = vi.spyOn(h.deps.net.indexer, "getVtxos");
        const scanner = new BoxScanner();
        const results = [];
        for (let i = 0; i < 4; i++) results.push((await scanner.scan(h.deps)).length);
        expect(results).toEqual([0, 0, 1, 1]);
        const pages = reads.mock.calls.map(([q]) => q!.scripts!);
        expect(pages.every(scripts => scripts.length <= 48)).toBe(true);
        expect(new Set(pages.flat()).size).toBe(112);
        expect(pages.flat().filter(s => s === P2TR("ff"))).toHaveLength(4);
    });

    it("leaves an unknown output retryable, and a confirmed withdrawal does not mark a box paid", async () => {
        setup();
        const wf = enqueue();
        await h.keeper.execute(wf);
        expect(h.wf.get(wf.id)).toMatchObject({ state: "pending", attempts: 1 });
        h.fakes.vtxos = [{ ...deposit, isSpent: true, arkTxId: claim }];
        await h.keeper.execute(h.wf.get(wf.id)!);
        expect(h.wf.get(wf.id)).toMatchObject({ state: "done", txid: null });
        expect((await current()).status).toBe("watching");
    });

    it("rejects an unrelated outpoint as evidence of a finished payout", async () => {
        setup();
        const get = vi.spyOn(h.deps.net.indexer, "getVtxos");
        const input = { ...deposit, isSpent: true, arkTxId: claim };
        h.fakes.vtxos = [input, { txid: claim, vout: 0 }];
        const response = await h.deps.net.indexer.getVtxos({ outpoints: [{ txid: deposit.txid, vout: 2 }] });
        get.mockResolvedValueOnce(response);
        expect(await reconcileSubmission(h.deps, claim, [deposit.txid + ":3"])).toBe("unknown");
        get.mockResolvedValueOnce(response).mockResolvedValueOnce(response);
        expect(await reconcileSubmission(h.deps, claim, [outpoint])).toBe("unknown");
    });

    it("completes interrupted claims only after the output appears and rolls back both records on write failure", async () => {
        setup();
        const wf = h.wf.transition(enqueue(), "submitting", { txid: claim, payload: { inputs: [outpoint] } });
        h.fakes.vtxos = [{ ...deposit, isSpent: true, arkTxId: claim }];
        await h.keeper.execute(wf);
        expect(h.wf.get(wf.id)?.state).toBe("submitting");
        expect((await current()).status).toBe("watching");
        h.fakes.vtxos.push({ txid: claim, vout: 0 });
        h.db.exec("CREATE TRIGGER stop_claim BEFORE UPDATE ON boxes BEGIN SELECT RAISE(ABORT, 'interrupted'); END");
        await h.keeper.execute(h.wf.get(wf.id)!);
        expect(h.wf.get(wf.id)?.state).toBe("submitting");
        expect(h.deps.bus.since(0)).toHaveLength(0);
        h.db.exec("DROP TRIGGER stop_claim");
        await h.keeper.execute(h.wf.get(wf.id)!);
        expect(h.wf.get(wf.id)).toMatchObject({ state: "done", txid: claim });
        expect((await current()).status).toBe("claimed");
        expect(h.deps.bus.since(0).map(e => e.type)).toEqual(["resolution", "workflow"]);
    });
});
