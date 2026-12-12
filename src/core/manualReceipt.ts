import { Extension, P2A, Transaction, asset, type VirtualCoin } from "@arkade-os/sdk";
import { base64, hex } from "@scure/base";
import type { Ctx } from "./actions.js";
import { packetOf } from "./audit.js";
import { resolvedVault, type VaultTerms } from "./market.js";
import { BINARY_VECTORS, redemptionPayout, type BinaryOutcome } from "./payout.js";

type ReceiptSource = Pick<Ctx, "ark" | "indexer">;
type Outpoint = { txid: string; vout: number };

const outpointKey = (o: Outpoint) => o.txid + ":" + o.vout;
const decode = (psbt: string) => Transaction.fromPSBT(base64.decode(psbt));

function indexedCoins(rows: VirtualCoin[], requested: Outpoint[]) {
    const byOutpoint = new Map<string, VirtualCoin>();
    const keys = new Set(requested.map(outpointKey));
    for (const row of rows) {
        const key = outpointKey(row);
        if (!keys.has(key)) continue;
        if (byOutpoint.has(key)) throw new Error("Duplicate indexed output in the claim.");
        byOutpoint.set(key, row);
    }
    return byOutpoint;
}

function indexedAssets(coin: VirtualCoin) {
    const balances = new Map<string, bigint>();
    for (const { assetId, amount } of coin.assets ?? []) {
        if (amount <= 0n || balances.has(assetId)) throw new Error("Invalid indexed assets in the claim.");
        balances.set(assetId, amount);
    }
    return balances;
}

function checkPacket(claim: Transaction, inputs: VirtualCoin[], outputs: VirtualCoin[]) {
    const packet = packetOf(claim);
    if (!packet) throw new Error("Claim transfer packet is missing.");
    const remainingInputs = inputs.map(indexedAssets);
    const remainingOutputs = outputs.map(indexedAssets);
    const seen = new Set<string>();
    for (const group of packet.groups) {
        const id = group.assetId?.toString();
        if (!id || seen.has(id) || group.controlAsset) throw new Error("Unexpected asset issuance in the claim.");
        seen.add(id);
        for (const moved of group.inputs) {
            const row = remainingInputs[moved.vin];
            if (moved.input.type !== asset.AssetInputType.Local || !row || row.get(id) !== moved.amount) {
                throw new Error("Claim inputs do not match the transfer packet.");
            }
            row.delete(id);
        }
        for (const moved of group.outputs) {
            const row = remainingOutputs[moved.vout];
            if (!row || row.get(id) !== moved.amount) throw new Error("Claim outputs do not match the transfer packet.");
            row.delete(id);
        }
    }
    if ([...remainingInputs, ...remainingOutputs].some(row => row.size)) {
        throw new Error("Indexed claim assets are absent from the transfer packet.");
    }
}

function checkpointLinks(claim: Transaction, checkpoints: Map<string, Transaction>) {
    const links: { checkpoint: Transaction; prev: Outpoint }[] = [];
    for (let vin = 0; vin < claim.inputsLength; vin++) {
        const input = claim.getInput(vin);
        const checkpoint = input.txid && checkpoints.get(hex.encode(input.txid));
        if (!checkpoint) return;
        if (input.index !== 0 || checkpoint.inputsLength !== 1 || checkpoint.outputsLength < 1) {
            throw new Error("Unexpected claim checkpoint.");
        }
        const original = checkpoint.getInput(0);
        if (!original.txid || original.index === undefined) throw new Error("Claim checkpoint has no original output.");
        links.push({ checkpoint, prev: { txid: hex.encode(original.txid), vout: original.index } });
    }
    if (new Set(links.map(link => outpointKey(link.prev))).size !== links.length) {
        throw new Error("Duplicate input in the claim.");
    }
    return links;
}

export async function manualReceipt(ctx: ReceiptSource, terms: VaultTerms, outcome: BinaryOutcome, ownerScript: string, txid: string) {
    if (!/^[0-9a-f]{64}$/.test(txid) || !/^5120[0-9a-f]{64}$/.test(ownerScript)) {
        throw new Error("Invalid claim transaction or wallet address.");
    }
    const { indexer } = ctx;
    const outpoints = [0, 1].map(vout => ({ txid, vout }));
    const [{ txs }, { vtxos }] = await Promise.all([
        indexer.getVirtualTxs([txid]), indexer.getVtxos({ outpoints }),
    ]);
    const claim = txs.map(decode).find(tx => tx.id === txid);
    const outputs = indexedCoins(vtxos, outpoints);
    const vaultOut = outputs.get(outpointKey(outpoints[0]!));
    const paid = outputs.get(outpointKey(outpoints[1]!));
    if (!claim || !vaultOut || !paid) return;
    if (claim.inputsLength < 2 || claim.outputsLength !== 4) throw new Error("Unexpected claim transaction shape.");
    const extras = [claim.getOutput(2), claim.getOutput(3)];
    if (extras.some(out => out.amount !== 0n || !out.script) ||
        !extras.some(out => Extension.isExtension(out.script!)) ||
        !extras.some(out => hex.encode(out.script!) === hex.encode(P2A.script))) {
        throw new Error("Unexpected extra outputs in the claim.");
    }
    for (const row of [vaultOut, paid]) {
        const out = claim.getOutput(row.vout);
        if (!out.script || hex.encode(out.script) !== row.script || out.amount !== BigInt(row.value)) {
            throw new Error("Indexed output does not match the claim transaction.");
        }
    }
    if (paid.script !== ownerScript) throw new Error("Claim pays a different wallet.");

    const ids = Array.from({ length: claim.inputsLength }, (_, vin) => {
        const input = claim.getInput(vin);
        if (!input.txid || input.index !== 0) throw new Error("Claim input does not reference a checkpoint output.");
        return hex.encode(input.txid);
    });
    if (new Set(ids).size !== ids.length) throw new Error("Duplicate claim checkpoint.");
    const checkpointTxs = (await indexer.getVirtualTxs(ids)).txs.map(decode);
    const links = checkpointLinks(claim, new Map(checkpointTxs.map(tx => [tx.id, tx])));
    if (!links) return;
    const originals = links.map(link => link.prev);
    const pending = indexedCoins((await indexer.getVtxos({ outpoints: originals })).vtxos, originals);
    const inputs: VirtualCoin[] = [];
    for (const { checkpoint, prev } of links) {
        const coin = pending.get(outpointKey(prev));
        if (!coin?.isSpent || !coin.spentBy || !coin.arkTxId) return;
        if (coin.settledBy || coin.spentBy !== checkpoint.id || coin.arkTxId !== txid ||
            checkpoint.getOutput(0).amount !== BigInt(coin.value)) throw new Error("The original output was not spent by this claim.");
        const witness = checkpoint.getInput(0).witnessUtxo;
        if (witness && (witness.amount !== BigInt(coin.value) || hex.encode(witness.script) !== coin.script)) {
            throw new Error("Indexed input does not match the claim checkpoint.");
        }
        inputs.push(coin);
    }
    checkPacket(claim, inputs, [vaultOut, paid]);
    const [vaultIn, ...wallet] = inputs;
    const vaultScript = hex.encode(resolvedVault(ctx.ark, terms, outcome).pkScript);
    const { ctrl, yes: yesId, no: noId } = terms.assets;
    for (const coin of [vaultIn!, vaultOut]) {
        if (coin.script !== vaultScript || coin.assets?.length !== 1 ||
            coin.assets[0]?.assetId !== ctrl || coin.assets[0].amount !== 1n) throw new Error("Claim does not match this resolved vault.");
    }
    const held = new Map<string, bigint>();
    let principal = 0n;
    for (const coin of wallet) {
        if (coin.script !== ownerScript || !coin.assets?.some(a => a.assetId === yesId || a.assetId === noId)) {
            throw new Error("Claim inputs do not belong to this wallet.");
        }
        principal += BigInt(coin.value);
        for (const { assetId, amount } of coin.assets) held.set(assetId, (held.get(assetId) ?? 0n) + amount);
    }
    const yes = held.get(yesId) ?? 0n;
    const no = held.get(noId) ?? 0n;
    held.delete(yesId);
    held.delete(noId);
    const retained = indexedAssets(paid);
    if (held.has(ctrl) || retained.size !== held.size || [...held].some(([id, amount]) => retained.get(id) !== amount)) {
        throw new Error("Claim must burn both share balances and preserve other assets.");
    }
    const payout = redemptionPayout([yes, no], BINARY_VECTORS[outcome], terms.unitSats);
    if (BigInt(paid.value) !== principal + payout || BigInt(vaultOut.value) !== BigInt(vaultIn!.value) - payout) {
        throw new Error("Indexed claim amount does not match the market payout.");
    }
    return { txid, yes, no, payout };
}
