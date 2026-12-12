import {
    ConditionWitness,
    EmulatorPacket,
    Extension,
    PrevArkTxField,
    Transaction,
    arkade,
    assertAllowedSighashTypes,
    assertSubmittedArkTxid,
    asset,
    attachPrevArkTxs,
    buildOffchainTx,
    getArkPsbtFields,
    matchServerCheckpoints,
    setArkPsbtField,
    submitViaEmulator,
    type ArkProvider,
    type EmulatorProvider,
    type ExtensionPacket,
    type Identity,
    type IndexerProvider,
    type TapLeafScript,
} from "@arkade-os/sdk";
import { RawWitness } from "@scure/btc-signer";
import { base64 } from "@scure/base";

export interface AssetAmount {
    assetId: string;
    amount: bigint;
}

export interface Coin {
    txid: string;
    vout: number;
    value: number;
    assets?: AssetAmount[];
}

type Contract = arkade.ArkadeContract;
type ArgValue = bigint | Uint8Array;

export type InputSpec =
    | { kind: "covenant"; coin: Coin; contract: Contract; fn: string; args?: Record<string, ArgValue> }
    | { kind: "tapscript"; coin: Coin; contract: Contract; fn: string; args?: Record<string, ArgValue> }
    | { kind: "wallet"; coin: Coin & { tapTree: Uint8Array; forfeitTapLeafScript: TapLeafScript } };

export interface OutputSpec {
    script: Uint8Array;
    amount: bigint;
    assets?: AssetAmount[];
}

export interface Network {
    ark: Pick<ArkProvider, "submitTx" | "finalizeTx">;
    emulator?: Pick<EmulatorProvider, "submitTx">;
    indexer: Pick<IndexerProvider, "getVirtualTxs">;
    checkpoint: Parameters<typeof buildOffchainTx>[2];
}

export interface BuiltTx {
    arkTx: Transaction;
    checkpoints: Transaction[];
    signerInputs: number[];
    usesEmulator: boolean;
}

function assetPacket(inputs: InputSpec[], outputs: OutputSpec[]): asset.Packet | undefined {
    const groups = new Map<string, { ins: asset.AssetInput[]; outs: asset.AssetOutput[] }>();
    const group = (id: string) => {
        let g = groups.get(id);
        if (!g) groups.set(id, (g = { ins: [], outs: [] }));
        return g;
    };
    inputs.forEach((input, vin) => {
        for (const a of input.coin.assets ?? []) group(a.assetId).ins.push(asset.AssetInput.create(vin, a.amount));
    });
    outputs.forEach((out, vout) => {
        for (const a of out.assets ?? []) {
            if (a.amount <= 0n) throw new Error("asset output amount must be positive");
            group(a.assetId).outs.push(asset.AssetOutput.create(vout, a.amount));
        }
    });
    if (groups.size === 0) return undefined;
    const ordered = [...groups.entries()].sort(([a], [b]) => (a < b ? -1 : 1));
    return asset.Packet.create(
        ordered.map(([id, g]) => asset.AssetGroup.create(asset.AssetId.fromString(id), null, g.ins, g.outs, [])),
    );
}

/** arkd turns an output below this into an unspendable OP_RETURN (subdust) VTXO; we never create one. */
export const DUST_SATS = 330n;

/** `opts.packet` supplies a raw asset packet (issuance) for txs whose inputs and outputs carry no transfer groups. */
export async function buildArkadeTx(
    net: Network,
    inputs: InputSpec[],
    outputs: OutputSpec[],
    opts: { packet?: asset.Packet } = {},
): Promise<BuiltTx> {
    const subdust = outputs.find((o) => o.amount < DUST_SATS);
    if (subdust) throw new Error(`output of ${subdust.amount} sats is below the ${DUST_SATS}-sat dust limit`);
    const entries: { vin: number; script: Uint8Array; witness: Uint8Array }[] = [];
    const signerInputs: number[] = [];
    const conditions = new Map<number, Uint8Array[]>();
    const routes = new Set<"operator" | "emulator">();
    const arkInputs = inputs.map((input, vin) => {
        const { txid, vout, value } = input.coin;
        if (input.kind === "wallet") {
            signerInputs.push(vin);
            return { txid, vout, value, tapLeafScript: input.coin.forfeitTapLeafScript, tapTree: input.coin.tapTree };
        }
        const { contract, fn, args = {} } = input;
        const compiled = contract.vtxoScript.functionByName(fn);
        if (!compiled || (input.kind === "covenant") !== Boolean(compiled.arkadeScript)) {
            throw new Error(`${fn} is not a ${input.kind} function`);
        }
        if (compiled.def.tapscript.csv) throw new Error(`${fn} requires an aged on-chain output`);
        const witness = (refs: arkade.WitnessRef[] = []) => refs.map((ref) => arkade.witnessRefToBytes(ref, args, contract.args));
        const condition = witness(compiled.def.tapscript.witness);
        if (condition.length) conditions.set(vin, condition);
        if (compiled.arkadeScript) {
            const route = contract.client.cosignRoute(contract, compiled);
            if (route !== "none") routes.add(route);
            entries.push({ vin, script: compiled.arkadeScript, witness: RawWitness.encode(witness(compiled.def.arkadeScript?.witness)) });
        } else {
            signerInputs.push(vin);
        }
        return {
            txid, vout, value, tapLeafScript: compiled.tapLeafScript, tapTree: contract.tapTree,
            operatorKeyTweaks: contract.vtxoScript.operatorKeyTweaks(compiled),
        };
    });
    const usesEmulator = routes.has("emulator");
    if (routes.size > 1) throw new Error("operator-signed and emulator-signed covenants cannot share a transaction");
    if (usesEmulator && !net.emulator) throw new Error("this legacy covenant needs its original emulator");

    const packets: ExtensionPacket[] = [];
    const assets = assetPacket(inputs, outputs);
    if (assets && opts.packet) throw new Error("raw packet cannot be combined with asset transfers");
    const transfers = assets ?? opts.packet;
    if (transfers) packets.push(transfers);
    if (entries.length > 0) packets.push(EmulatorPacket.create(entries));

    const txOutputs = outputs.map(({ script, amount }) => ({ script, amount }));
    if (packets.length > 0) txOutputs.push(Extension.create(packets).txOut());
    const { arkTx, checkpoints } = buildOffchainTx(arkInputs, txOutputs, net.checkpoint);
    for (const [vin, condition] of conditions) {
        setArkPsbtField(arkTx, vin, ConditionWitness, condition);
        setArkPsbtField(checkpoints[vin]!, 0, ConditionWitness, condition);
    }
    if (entries.length > 0) await attachPrevArkTxs(arkTx, inputs.map((i) => i.coin.txid), net.indexer);
    return { arkTx, checkpoints, signerInputs, usesEmulator };
}

export async function signInputs(built: BuiltTx, identity: Identity, indexes: number[]): Promise<void> {
    if (indexes.length === 0) return;
    built.arkTx = await identity.sign(built.arkTx, indexes);
    if (!built.usesEmulator) return;
    for (const i of indexes) built.checkpoints[i] = await identity.sign(built.checkpoints[i]!, [0]);
}

export function txidOf(built: BuiltTx): string {
    return built.arkTx.id;
}

export function hasPrevArkTx(built: BuiltTx, vin: number): boolean {
    return getArkPsbtFields(built.arkTx, vin, PrevArkTxField).length > 0;
}

export async function submitArkadeTx(
    net: Network,
    built: BuiltTx,
    signCheckpoints?: (cp: Transaction, vin: number) => Promise<Transaction>,
    beforeFinalize?: (pending: { txid: string; checkpoints: string[] }) => void | Promise<void>,
): Promise<{ txid: string }> {
    if (built.usesEmulator) {
        if (!net.emulator) throw new Error("this legacy covenant needs its original emulator");
        const { txid } = await submitViaEmulator(net.emulator, built, undefined, { inputIndexes: [] });
        return { txid };
    }
    if (built.signerInputs.length > 0 && !signCheckpoints) throw new Error("arkd submission needs a checkpoint signer");
    const encode = (tx: Transaction) => base64.encode(tx.toPSBT());
    const res = await net.ark.submitTx(encode(built.arkTx), built.checkpoints.map(encode));
    assertSubmittedArkTxid(res, built.arkTx, "submitTx");
    const matched = matchServerCheckpoints(res.signedCheckpointTxs, built.checkpoints, "submitTx");
    for (const { server } of matched) assertAllowedSighashTypes(server);
    const userCheckpoints = new Map(built.signerInputs.map((vin) => [built.checkpoints[vin]!.id, vin]));
    const finalCps = await Promise.all(matched.map(async ({ server, local }) => {
        const vin = userCheckpoints.get(local.id);
        const signed = vin === undefined ? server : await signCheckpoints!(server, vin);
        if (signed.id !== local.id) throw new Error("checkpoint signer changed the transaction");
        const [condition] = getArkPsbtFields(local, 0, ConditionWitness);
        if (condition && !getArkPsbtFields(signed, 0, ConditionWitness).length) {
            setArkPsbtField(signed, 0, ConditionWitness, condition);
        }
        return encode(signed);
    }));
    await beforeFinalize?.({ txid: res.arkTxid, checkpoints: finalCps });
    await finalizeTx(net, res.arkTxid, finalCps);
    return { txid: res.arkTxid };
}

/** Finalize only: arkd refuses a resubmitted ark tx, but keys finalization by txid so repeating it is safe. */
async function finalizeTx(net: Network, txid: string, checkpoints: string[], attempts = 3): Promise<void> {
    for (let i = 1; ; i++) {
        try {
            return await net.ark.finalizeTx(txid, checkpoints);
        } catch (err) {
            if (i >= attempts || /valid stage|not found|signature|invalid/i.test(String(err))) throw err;
            await new Promise((r) => setTimeout(r, 500 * i));
        }
    }
}
