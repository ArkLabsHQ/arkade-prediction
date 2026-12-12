import type { Ctx } from "./actions.js";

type Index = Pick<Ctx["indexer"], "getVtxos">;
type Outpoint = { txid: string; vout: number };

// arkd can retain a virtual transaction even after rejecting it. Wallet and keeper actions create output zero at finalization.
export async function hasIndexedOutput(indexer: Index, txid: string): Promise<boolean> {
    const { vtxos } = await indexer.getVtxos({ outpoints: [{ txid, vout: 0 }] });
    return vtxos.some(v => v.txid === txid && v.vout === 0);
}

export async function reconcileFill(indexer: Index, txid: string, inputs: Outpoint[]) {
    if (await hasIndexedOutput(indexer, txid)) return "confirmed";
    const { vtxos } = await indexer.getVtxos({ outpoints: inputs.map(({ txid, vout }) => ({ txid, vout })) });
    const exact = vtxos.filter(v => inputs.some(i => i.txid === v.txid && i.vout === v.vout));
    if (exact.some(v => v.arkTxId === txid)) return "uncertain";
    // One conflicting spend proves that the original atomic fill can never settle.
    if (exact.some(v => v.isSpent && (v.settledBy || v.arkTxId))) return "conflict";
    return "uncertain";
}
