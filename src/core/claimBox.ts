import { Transaction } from "@arkade-os/sdk";
import { base64, hex } from "@scure/base";
import { traceRenewals } from "../../packages/executor/src/history.js";
import claimBoxArtifact from "../../contracts/artifacts/claim_box.json" with { type: "json" };
import type { Coin } from "./arkadeTx.js";
import { contractCoin, execute, type Ctx } from "./actions.js";
import { marketContracts, resolvedVault, type ArkadeClient, type Contract, type VaultTerms } from "./market.js";
import { BINARY_VECTORS, redemptionPayout, type BinaryOutcome } from "./payout.js";
import oldClaimBox from "../../contracts/legacy/claim_box.v2.json" with { type: "json" };
import { exitSequence, instantiate, loadProgram, type ContractArtifact } from "./programs.js";

const OLD_BOX = loadProgram(oldClaimBox as ContractArtifact);
export const CLAIM_BOX_PROGRAM = loadProgram(claimBoxArtifact as ContractArtifact);
export const CLAIM_BOX_TEMPLATE = claimBoxArtifact.fingerprint;

export interface BoxOwner {
    /** x-only key that can always withdraw (with the operator) or exit after the CSV delay. */
    owner: Uint8Array;
    /** P2TR pkScript that receives the automatic payout. */
    ownerScript: Uint8Array;
}

export function claimBoxContract(ark: ArkadeClient, terms: VaultTerms, o: BoxOwner): Contract {
    const { resolved } = marketContracts(ark, terms);
    const legacy = (terms.vaultVersion ?? 3) < 3;
    return instantiate(ark, legacy ? OLD_BOX : CLAIM_BOX_PROGRAM, {
        owner: o.owner,
        ownerProgram: o.ownerScript.slice(2),
        resolvedYes: resolved.yes.pkScript.slice(2),
        resolvedNo: resolved.no.pkScript.slice(2),
        resolvedInvalid: resolved.invalid.pkScript.slice(2),
        exit: legacy ? terms.exitDelaySeconds : exitSequence(terms.exitDelaySeconds),
    });
}

const held = (c: Coin, id: string) => (c.assets ?? []).filter((a) => a.assetId === id).reduce((s, a) => s + a.amount, 0n);

/** Permissionless: burns every claim in the box against the resolved vault and pays the owner. */
export async function autoClaim(ctx: Ctx, terms: VaultTerms, outcome: BinaryOutcome, o: BoxOwner, box: Coin) {
    const vault = marketContracts(ctx.ark, terms).resolved[outcome];
    const coin = await contractCoin(ctx, vault, terms.assets.ctrl);
    if (!coin) throw new Error("resolved vault not found");
    const yesBurn = held(box, terms.assets.yes);
    const noBurn = held(box, terms.assets.no);
    if (yesBurn + noBurn === 0n) throw new Error("box holds no claims");
    const payout = redemptionPayout([yesBurn, noBurn], BINARY_VECTORS[outcome], terms.unitSats);
    const result = await execute(ctx, [
        { kind: "covenant", coin, contract: vault, fn: "redeem", args: { yesBurn, noBurn } },
        { kind: "covenant", coin: box, contract: claimBoxContract(ctx.ark, terms, o), fn: "claim" },
    ], [
        { script: vault.pkScript, amount: BigInt(coin.value) - payout, assets: [{ assetId: terms.assets.ctrl, amount: 1n }] },
        { script: o.ownerScript, amount: BigInt(box.value) + payout },
    ]);
    return { ...result, payout };
}

export interface ClaimTicket {
    txid: string;
    vout: number;
    script: string;
    ownerScript: string;
    side: "yes" | "no";
    quantity: bigint;
}

export async function claimReceipt(
    ctx: Pick<Ctx, "ark" | "indexer">, terms: VaultTerms, outcome: BinaryOutcome, ticket: ClaimTicket,
) {
    const { indexer } = ctx;
    const history = await indexer.getVtxos({ scripts: [ticket.script] });
    const trace = traceRenewals(history.vtxos, ticket);
    if (!trace) return;
    const { coin, commitments } = trace;
    const share = coin.assets?.[0];
    if (coin.assets?.length !== 1 || share?.assetId !== terms.assets[ticket.side] ||
        share.amount !== ticket.quantity || ticket.quantity <= 0n) throw new Error("Claim box does not match the purchased shares.");
    if (!coin.isSpent || !coin.arkTxId || !coin.spentBy) return;

    const txid = coin.arkTxId;
    const [{ txs }, { vtxos }] = await Promise.all([
        indexer.getVirtualTxs([txid, coin.spentBy]),
        indexer.getVtxos({ outpoints: [{ txid, vout: 0 }, { txid, vout: 1 }] }),
    ]);
    const transactions = txs.map(psbt => Transaction.fromPSBT(base64.decode(psbt)));
    const claim = transactions.find(t => t.id === txid);
    const checkpoint = transactions.find(t => t.id === coin.spentBy);
    const vault = vtxos.find(v => v.txid === txid && v.vout === 0);
    const paid = vtxos.find(v => v.txid === txid && v.vout === 1);
    if (!checkpoint || !claim || !vault || !paid) return;
    const spends = (tx: Transaction, i: number, prev: string, vout: number) => {
        if (tx.inputsLength <= i) return false;
        const input = tx.getInput(i);
        return input.txid && hex.encode(input.txid) === prev && input.index === vout;
    };
    if (!spends(claim, 1, checkpoint.id, 0) || !spends(checkpoint, 0, coin.txid, coin.vout)) {
        throw new Error("The payout does not spend this claim box.");
    }
    for (const row of [vault, paid]) {
        const output = claim.outputsLength > row.vout && claim.getOutput(row.vout);
        if (!output || !output.script || hex.encode(output.script) !== row.script || output.amount !== BigInt(row.value)) {
            throw new Error("Indexed output does not match the claim transaction.");
        }
    }
    const script = hex.encode(resolvedVault(ctx.ark, terms, outcome).pkScript);
    if (vault.script !== script || held(vault, terms.assets.ctrl) !== 1n) throw new Error("The payout does not match the resolved vault.");
    const burns = ticket.side === "yes" ? [ticket.quantity, 0n] : [0n, ticket.quantity];
    const payout = redemptionPayout(burns, BINARY_VECTORS[outcome], terms.unitSats);
    if (paid.script !== ticket.ownerScript || paid.assets?.length || BigInt(paid.value) !== BigInt(coin.value) + payout) {
        throw new Error("The returned amount or recipient does not match your ticket.");
    }
    return { txid, commitments, payout: Number(payout), carrier: coin.value };
}
