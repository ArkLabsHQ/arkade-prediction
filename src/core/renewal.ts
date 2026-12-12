import { arkade, type SignerSession } from "@arkade-os/sdk";
import type { Coin } from "./arkadeTx.js";
import type { ArkadeClient, Contract } from "./market.js";

export interface RenewTarget {
    coin: Coin;
    contract: Contract;
    fn?: string;
}

export async function renewCovenantVtxos(
    ark: ArkadeClient,
    targets: RenewTarget[],
    session?: SignerSession,
    opts: { signal?: AbortSignal } = {},
) {
    if (!ark.indexer) throw new Error("renewal requires an indexer");
    const outpoints = targets.map(({ coin: { txid, vout } }) => ({ txid, vout }));
    const { vtxos } = await ark.indexer.getVtxos({ outpoints });
    const live = targets.map(({ coin, contract, fn }) => {
        const current = vtxos.find((v) => v.txid === coin.txid && v.vout === coin.vout);
        if (!current || current.isSpent || current.settledBy) throw new Error("renewal input no longer available");
        return { coin: current, contract, fn };
    });
    return arkade.renewProgramContractOutputs(ark, live, { ...opts, session });
}
