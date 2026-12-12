import { Transaction, type VirtualCoin } from "@arkade-os/sdk";
import { base64, hex } from "@scure/base";
import { traceRenewals } from "../../packages/executor/src/history.js";
import claimBoxArtifact from "../../contracts/artifacts/claim_box.json" with { type: "json" };
import type { Coin, InputSpec, OutputSpec } from "./arkadeTx.js";
import { CARRIER_SATS, changeOutput, contractCoin, execute, type Ctx, type WalletCoin } from "./actions.js";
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

export function planClaimDeposit(
    ark: ArkadeClient, terms: VaultTerms, owner: BoxOwner, coins: WalletCoin[], expected: { yes: bigint; no: bigint },
): { inputs: InputSpec[]; outputs: OutputSpec[] } {
    if (terms.vaultVersion !== 3 || !terms.assets.yes || !terms.assets.no || terms.assets.yes === terms.assets.no) {
        throw new Error("This market does not support automatic payout setup.");
    }
    if (owner.owner.length !== 32 || owner.ownerScript.length !== 34 || owner.ownerScript[0] !== 0x51 || owner.ownerScript[1] !== 32) {
        throw new Error("The payout address is invalid.");
    }
    if (expected.yes < 0n || expected.no < 0n || expected.yes + expected.no === 0n) throw new Error("No shares to move.");
    const { yes, no } = terms.assets;
    const seen = new Set<string>();
    const selected: WalletCoin[] = [];
    const plain: WalletCoin[] = [];
    for (const coin of coins) {
        const id = coin.txid + ":" + coin.vout;
        if (seen.has(id)) throw new Error("Duplicate wallet output. Refresh the wallet.");
        seen.add(id);
        if (("isSpent" in coin && coin.isSpent) || ("isSwept" in coin && coin.isSwept) || ("settledBy" in coin && coin.settledBy)) continue;
        if (!Number.isSafeInteger(coin.value) || coin.value <= 0 || coin.assets?.some(a => a.amount <= 0n)) {
            throw new Error("Unexpected wallet balance. Refresh the wallet.");
        }
        if (!coin.assets?.length) plain.push(coin);
        else if (held(coin, yes) || held(coin, no)) selected.push(coin);
    }
    const total = (id: string) => selected.reduce((sum, coin) => sum + held(coin, id), 0n);
    if (total(yes) !== expected.yes || total(no) !== expected.no) throw new Error("Your shares changed. Review the current balance before continuing.");
    const assets = [{ assetId: yes, amount: expected.yes }, { assetId: no, amount: expected.no }].filter(a => a.amount > 0n);
    let sats = selected.reduce((sum, coin) => sum + BigInt(coin.value), 0n);
    const needsChange = selected.some(coin => coin.assets?.some(a => a.assetId !== yes && a.assetId !== no));
    if (sats !== CARRIER_SATS || needsChange) {
        for (const coin of plain.sort((a, b) => b.value - a.value)) {
            if (sats >= 2n * CARRIER_SATS) break;
            selected.push(coin);
            sats += BigInt(coin.value);
        }
        if (sats < 2n * CARRIER_SATS) throw new Error("Add sats to your wallet to cover the refundable deposit and keep your change spendable.");
    }
    const inputs: InputSpec[] = selected.map(coin => ({ kind: "wallet", coin }));
    const outputs = [
        { script: claimBoxContract(ark, terms, owner).pkScript, amount: CARRIER_SATS, assets },
        ...changeOutput({ script: owner.ownerScript }, inputs, sats - CARRIER_SATS, assets),
    ];
    return { inputs, outputs };
}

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
    if (!coin.isSpent || coin.settledBy) return;
    const receipt = await verifySpend(indexer, terms, outcome, hex.encode(resolvedVault(ctx.ark, terms, outcome).pkScript), ticket.ownerScript, coin);
    if (!receipt || receipt === "withdrawal") return;
    return { txid: receipt.txid, commitments, payout: Number(receipt.payout), carrier: coin.value };
}

export interface PayoutReceipt {
    txid: string;
    payout: bigint;
    deposit: bigint;
    yes: bigint;
    no: bigint;
}

async function verifySpend(
    indexer: Ctx["indexer"], terms: VaultTerms, outcome: BinaryOutcome, vaultScript: string, ownerScript: string, coin: VirtualCoin,
): Promise<PayoutReceipt | "withdrawal" | undefined> {
    if (!coin.arkTxId || !coin.spentBy) return;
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
    if (!checkpoint || !claim || !vault) return;
    const spends = (tx: Transaction, i: number, prev: string, vout: number) => {
        if (tx.inputsLength <= i) return false;
        const input = tx.getInput(i);
        return input.txid && hex.encode(input.txid) === prev && input.index === vout;
    };
    if (!spends(checkpoint, 0, coin.txid, coin.vout)) throw new Error("The checkpoint does not spend this claim box.");
    const yes = held(coin, terms.assets.yes);
    const no = held(coin, terms.assets.no);
    if (claim.inputsLength === 1 && spends(claim, 0, checkpoint.id, 0) && vault.script === ownerScript
        && held(vault, terms.assets.yes) === yes && held(vault, terms.assets.no) === no) return "withdrawal";
    if (!paid) return;
    if (!spends(claim, 1, checkpoint.id, 0)) throw new Error("The payout does not spend this claim box.");
    for (const row of [vault, paid]) {
        const output = claim.outputsLength > row.vout && claim.getOutput(row.vout);
        if (!output || !output.script || hex.encode(output.script) !== row.script || output.amount !== BigInt(row.value)) {
            throw new Error("Indexed output does not match the claim transaction.");
        }
    }
    if (vault.script !== vaultScript || held(vault, terms.assets.ctrl) !== 1n) throw new Error("The payout does not match the resolved vault.");
    const payout = redemptionPayout([yes, no], BINARY_VECTORS[outcome], terms.unitSats);
    const deposit = BigInt(coin.value);
    if (paid.script !== ownerScript || paid.assets?.length || BigInt(paid.value) !== deposit + payout) {
        throw new Error("The returned amount or recipient does not match your ticket.");
    }
    return { txid, payout, deposit, yes, no };
}

/** A restored wallet can find payouts from its contract alone. Only terminal spends count, never batch transfers. */
export async function claimBoxReceipts(
    ctx: Pick<Ctx, "ark" | "indexer">, terms: VaultTerms, outcome: BinaryOutcome, owner: BoxOwner,
) {
    const script = hex.encode(claimBoxContract(ctx.ark, terms, owner).pkScript);
    const vault = hex.encode(resolvedVault(ctx.ark, terms, outcome).pkScript);
    const recipient = hex.encode(owner.ownerScript);
    const { vtxos } = await ctx.indexer.getVtxos({ scripts: [script] });
    const spends = new Map<string, VirtualCoin>();
    for (const v of vtxos) {
        if (v.script !== script || !v.isSpent || v.settledBy) continue;
        if (held(v, terms.assets.yes) + held(v, terms.assets.no) === 0n) continue;
        spends.set(v.txid + ":" + v.vout, v);
    }

    const receipts = new Map<string, PayoutReceipt>();
    let incomplete = 0;
    const coins = [...spends.values()];
    for (let i = 0; i < coins.length; i += 4) {
        const batch = await Promise.allSettled(coins.slice(i, i + 4).map(coin =>
            verifySpend(ctx.indexer, terms, outcome, vault, recipient, coin)));
        for (const result of batch) {
            if (result.status === "rejected" || !result.value) incomplete++;
            else if (result.value !== "withdrawal") receipts.set(result.value.txid, result.value);
        }
    }
    return { receipts: [...receipts.values()], incomplete };
}
