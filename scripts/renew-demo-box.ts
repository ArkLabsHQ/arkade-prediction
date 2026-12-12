import "../src/node/eventsource.js";
import assert from "node:assert/strict";
import { SingleKey } from "@arkade-os/sdk";
import { hex } from "@scure/base";
import { traceRenewals } from "../packages/executor/src/history.js";
import { claimBoxContract } from "../src/core/claimBox.js";
import { renewCovenantVtxos } from "../src/core/renewal.js";
import { coinFromJson, termsFromJson, type BoxJson, type ConfigJson, type MarketJson } from "../src/shared/api.js";
import { connectChain } from "../src/web/chain.js";
import type { DemoRound } from "../src/web/demoRound.js";

export async function renewDemoBox(base: URL, config: ConfigJson, trade: DemoRound) {
    for (const url of [base, new URL(config.arkServerUrl)]) assert(["127.0.0.1", "localhost"].includes(url.hostname));
    assert(config.network === "regtest" && config.demoOracleKey && config.devFaucet && !config.emulatorUrl);
    const chain = await connectChain(config);
    assert.equal((await chain.arkProvider.getInfo()).network, "regtest");
    const market: MarketJson = await fetch(new URL("/api/markets/" + trade.id, base)).then(r => r.json());
    const { boxes }: { boxes: BoxJson[] } = await fetch(new URL("/api/boxes?ownerScript=" + trade.buyerScript, base)).then(r => r.json());
    assert(market.terms && market.vaultTxid === trade.vaultTxid && market.vault.phase === "open");
    const box = boxes.find(b => b.script === trade.boxScript && b.ownerScript === trade.buyerScript && b.marketId === trade.id);
    assert(box);
    const coin = box.coins.find(c => c.txid === trade.tradeTxid && c.vout === trade.boxVout);
    assert(trade.tradeTxid && trade.boxVout !== undefined);
    const contract = claimBoxContract(chain.ark, termsFromJson(market.terms), {
        owner: hex.decode(box.owner), ownerScript: hex.decode(box.ownerScript),
    });
    assert.equal(hex.encode(contract.pkScript), trade.boxScript);
    const origin = { txid: trade.tradeTxid, vout: trade.boxVout, script: box.script };
    const existing = async () => {
        const { vtxos } = await chain.indexer.getVtxos({ scripts: [box.script] });
        return traceRenewals(vtxos, origin)?.commitments[0];
    };
    // A watch can renew the purchased output while the browser is still closing.
    const renewed = await existing();
    if (renewed) return renewed;
    let failure: unknown = new Error("No matching claim box or confirmed renewal");
    if (coin) {
        try {
            const batch = await renewCovenantVtxos(chain.ark, [{ coin: coinFromJson(coin), contract }],
                SingleKey.fromRandomBytes().signerSession(), { signal: AbortSignal.timeout(55_000) });
            return batch.commitmentTxid;
        } catch (error) {
            failure = error;
        }
    }
    for (let attempt = 0; attempt < 10; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 500));
        const confirmed = await existing();
        if (confirmed) return confirmed;
    }
    throw failure;
}
