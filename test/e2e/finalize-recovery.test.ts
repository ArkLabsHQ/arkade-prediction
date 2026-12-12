import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Ctx } from "../../src/core/actions.js";
import type { OfferJson } from "../../src/shared/api.js";
import { connectArkade, faucet, indexerProvider, waitFor } from "./env.js";
import { faucetTrader, registeredMarket } from "./flows.js";
import { network } from "./market.js";
import { startServer, type TestServer } from "./server.js";

const servers: TestServer[] = [];
afterEach(async () => {
    for (const s of servers.splice(0)) await s.stop();
});

const exited = (s: TestServer) => new Promise<number | null>((r) => (s.proc.exitCode !== null || s.proc.signalCode !== null ? r(s.proc.exitCode) : s.proc.once("exit", r)));
const lpWorkflow = (dataDir: string, marketId: string) => {
    const db = new DatabaseSync(join(dataDir, "apm.sqlite"), { readOnly: true });
    try {
        const row = db.prepare("SELECT state, txid, payload FROM workflows WHERE kind = 'lp-liquidity' AND market_id = ?").get(marketId) as { state: string; txid: string; payload: string };
        return { ...row, payload: JSON.parse(row.payload) as {
            step?: string; inputs?: string[]; finalCheckpoints?: string[]; minted?: string; yesFundingTxid?: string; noFundingTxid?: string;
        } };
    } finally {
        db.close();
    }
};
const outpoint = (o: string) => ({ txid: o.split(":")[0]!, vout: Number(o.split(":")[1]) });

describe("crash between arkd accepting and finalizing an Arkade transaction", () => {
    it.each(["minted", "yesFundingTxid"] as const)("finishes the accepted %s transaction on restart", { timeout: 1_200_000 }, async (step) => {
        const ark = await connectArkade();
        const ctx: Ctx = { ark, net: network(ark), indexer: indexerProvider };
        const s1 = await startServer({ port: 37411, env: { APM_FAULT: `before-finalize:lp-liquidity:${step}` } });
        servers.push(s1);
        const ov = await s1.api<{ wallets: { operator: { address: string }; lp: { address: string } } }>("/api/admin/overview", { admin: true });
        await faucet(ov.body.wallets.operator.address, 200_000);
        await faucet(ov.body.wallets.lp.address, 100_000);
        const alice = await faucetTrader(s1, 40_000);
        const m = await registeredMarket(s1, ctx, alice, 900);

        const lp = await s1.api(`/api/admin/markets/${m.marketId}/liquidity`, { method: "POST", admin: true, body: JSON.stringify({ sets: "2", yesAsk: "600", noAsk: "450" }) });
        expect(lp.status).toBe(200);
        expect(await exited(s1)).toBe(137);
        const crashed = lpWorkflow(s1.dataDir, m.marketId);
        expect(crashed.state).toBe("submitting");
        expect(crashed.payload.step).toBe(step);
        expect(crashed.payload.finalCheckpoints?.length).toBeGreaterThan(0);
        const inputOutpoints = crashed.payload.inputs!.map(outpoint);
        const { vtxos: inputs } = await indexerProvider.getVtxos({ outpoints: inputOutpoints });
        expect(inputs).toHaveLength(inputOutpoints.length);
        expect(inputs.every((v) => v.isSpent)).toBe(true);
        expect((await indexerProvider.getVtxos({ outpoints: [0, 1, 2].map((vout) => ({ txid: crashed.txid, vout })) })).vtxos).toHaveLength(0);

        const s2 = await startServer({ port: 37412, dataDir: s1.dataDir, env: { ...s1.env, APM_FAULT: "" } });
        servers.push(s2);
        const { asks, resumed } = await waitFor(async () => {
            const resumed = lpWorkflow(s2.dataDir, m.marketId);
            if (resumed.state !== "done") return false;
            const r = await s2.api<{ offers: OfferJson[] }>(`/api/markets/${m.marketId}/offers?status=open`);
            return r.body.offers.length === 2 && { asks: r.body.offers, resumed };
        }, { what: "both LP asks after recovery", timeoutMs: 240_000, intervalMs: 3000 });
        expect(resumed.payload[step]).toBe(crashed.txid);
        expect(asks.map((a) => [a.outcome, a.id, a.remaining]).sort()).toEqual([
            ["no", `${resumed.payload.noFundingTxid}:0`, "2"],
            ["yes", `${resumed.payload.yesFundingTxid}:0`, "2"],
        ]);
        expect(s2.logs.some((line) => line.includes('"msg":"finalized an interrupted submission"') && line.includes(crashed.txid))).toBe(true);
        const { vtxos: finalized } = await indexerProvider.getVtxos({ outpoints: [{ txid: crashed.txid, vout: 0 }] });
        expect(finalized).toHaveLength(1);
        expect(finalized[0]?.isSpent).toBe(false);
        if (step === "minted") {
            expect(finalized[0]?.value).toBe(4000);
            expect(finalized[0]?.assets).toContainEqual({ assetId: m.terms.assets.ctrl, amount: 1n });
        }
        console.log(`${step} transaction ${crashed.txid} finalized after restart; asks ${asks.map((a) => a.id).join(", ")}`);
    });
});
