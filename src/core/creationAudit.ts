import { Transaction, asset } from "@arkade-os/sdk";
import { base64, hex } from "@scure/base";
import { DUST_SATS } from "./arkadeTx.js";
import { assetIdOf } from "./assets.js";
import { AuditError, packetOf, type AuditSource } from "./audit.js";
import { genesisPacket, type MarketAssets } from "./market.js";

export async function verifyDraftIssuance(
    indexer: AuditSource["indexer"], txid: string, marketId: string, ownerScript: string,
): Promise<MarketAssets> {
    if (!/^[0-9a-f]{64}$/.test(txid) || !/^5120[0-9a-f]{64}$/.test(ownerScript)) {
        throw new AuditError("issuance-identity", "The saved share transaction or creator address is invalid.");
    }

    const { txs } = await indexer.getVirtualTxs([txid]);
    const tx = txs.map(p => Transaction.fromPSBT(base64.decode(p))).find(t => t.id === txid);
    if (!tx) throw new AuditError("tx-not-found", "The share issuance transaction is not indexed yet.");

    const groups = packetOf(tx)?.groups ?? [];
    const expected = genesisPacket(marketId, 0, 1n).groups;
    if (expected.some((group, i) => group.toString() !== groups[i]?.toString())) {
        throw new AuditError("issuance-assets", "The issuance does not match the shares and market in this draft.");
    }

    const out = tx.outputsLength > 0 ? tx.getOutput(0) : undefined;
    if (!out?.script || hex.encode(out.script) !== ownerScript || out.amount === undefined || out.amount < DUST_SATS) {
        throw new AuditError("issuance-output", "The share issuance did not fund the creator address.");
    }

    const assets: MarketAssets = { ctrl: assetIdOf(txid, 0), yes: assetIdOf(txid, 1), no: assetIdOf(txid, 2) };
    const amounts = new Map(Object.values(assets).map(id => [id, 1n]));
    for (const group of groups.slice(expected.length)) {
        const id = group.assetId?.toString();
        const value = group.inputs.reduce((sum, i) => sum + i.amount, 0n);
        if (!id || amounts.has(id) || value <= 0n || group.inputs.some(i =>
            i.input.type !== asset.AssetInputType.Local || i.vin >= tx.inputsLength || i.amount <= 0n
        )) throw new AuditError("issuance-transfer", "The issuance includes an unexpected asset transfer.");
        const transfer = asset.AssetGroup.create(group.assetId, null, group.inputs, [asset.AssetOutput.create(0, value)], []);
        if (group.toString() !== transfer.toString()) {
            throw new AuditError("issuance-transfer", "The issuance does not preserve the creator's existing assets.");
        }
        amounts.set(id, value);
    }

    const { vtxos } = await indexer.getVtxos({ outpoints: [{ txid, vout: 0 }] });
    const exact = vtxos.filter(v => v.txid === txid && v.vout === 0);
    if (!exact.length) throw new AuditError("tx-not-found", "The share issuance output is not indexed yet.");
    const coin = exact[0]!;
    if (exact.length !== 1 || coin.script !== ownerScript || !Number.isSafeInteger(coin.value) ||
        BigInt(coin.value) !== out.amount || coin.assets?.length !== amounts.size ||
        new Map(coin.assets.map(a => [a.assetId, a.amount])).size !== amounts.size ||
        coin.assets.some(a => amounts.get(a.assetId) !== a.amount)) {
        throw new AuditError("issuance-index", "The indexed creator output does not match the share issuance transaction.");
    }
    return assets;
}
