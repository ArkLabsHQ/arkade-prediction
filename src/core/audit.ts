import { Extension, Transaction, asset, type IndexerProvider } from "@arkade-os/sdk";
import { base64, hex } from "@scure/base";
import { assetIdOf } from "./assets.js";
import { marketContracts, type ArkadeClient, type MarketAssets, type VaultTerms, type VaultVersion } from "./market.js";

/** A market that fails the genesis audit; `code` names the broken rule. */
export class AuditError extends Error {
    constructor(readonly code: string, message: string) {
        super(message);
    }
}

/** What the audit reads: an indexer, and the Arkade client the covenant scripts are derived with. */
export interface AuditSource {
    ark: ArkadeClient;
    indexer: Pick<IndexerProvider, "getVtxos" | "getVirtualTxs">;
}

async function fetchTx(indexer: AuditSource["indexer"], txid: string): Promise<Transaction> {
    const { txs } = await indexer.getVirtualTxs([txid]);
    const tx = txs.map((p) => Transaction.fromPSBT(base64.decode(p))).find((t) => t.id === txid);
    if (!tx) throw new AuditError("tx-not-found", `transaction ${txid} is not known to the indexer`);
    return tx;
}

export function packetOf(tx: Transaction): asset.Packet | undefined {
    try {
        return Extension.fromTx(tx).getPackets().find((p) => p.type() === asset.Packet.PACKET_TYPE) as asset.Packet | undefined;
    } catch {
        return undefined;
    }
}

const outSum = (g: asset.AssetGroup) => g.outputs.reduce((s, o) => s + o.amount, 0n);
const inSum = (g: asset.AssetGroup) => g.inputs.reduce((s, i) => s + i.input.amount, 0n);
const groupFor = (p: asset.Packet, id: string) => p.groups.find((g) => g.assetId?.toString() === id);

function assertAssetIds(assets: MarketAssets, genesisTxid: string): void {
    const ids = [0, 1, 2].map((i) => assetIdOf(genesisTxid, i));
    if (ids[0] !== assets.ctrl || ids[1] !== assets.yes || ids[2] !== assets.no) {
        throw new AuditError("asset-ids", "asset ids do not derive from the genesis txid");
    }
}

async function fundingOf(indexer: AuditSource["indexer"], assets: MarketAssets, genesisTxid: string, vaultTxid: string) {
    assertAssetIds(assets, genesisTxid);
    const t0 = packetOf(await fetchTx(indexer, genesisTxid));
    const [ctrl, yes, no] = t0?.groups ?? [];
    if (!t0 || !ctrl || !yes || !no) throw new AuditError("genesis-shape", "genesis must issue CTRL, YES, NO as its first three groups");
    // Later groups may only carry the creator's existing assets through; any other issuance is refused.
    if (t0.groups.slice(3).some((g) => g.assetId === null)) throw new AuditError("genesis-shape", "genesis may not issue anything besides CTRL, YES, NO");
    const fresh = (g: asset.AssetGroup) => g.assetId === null && g.inputs.length === 0;
    const byCtrl = (g: asset.AssetGroup) => g.controlAsset?.ref.type === asset.AssetRefType.ByGroup && g.controlAsset.ref.groupIndex === 0;
    if (!fresh(ctrl) || ctrl.controlAsset !== null || ctrl.outputs.length !== 1 || outSum(ctrl) !== 1n) {
        throw new AuditError("genesis-ctrl", "CTRL must be a fresh supply of 1 with no control");
    }
    if (!fresh(yes) || !fresh(no) || !byCtrl(yes) || !byCtrl(no)) throw new AuditError("genesis-claims", "YES/NO must be fresh and controlled by CTRL");
    const seed = outSum(yes);
    if (seed <= 0n || outSum(no) !== seed) throw new AuditError("genesis-seed", "YES and NO seed supplies must match");
    const ctrlVout = ctrl.outputs[0]!.vout;
    // Registration follows the vault tx immediately; give the indexer a moment to record the spend.
    let spender: string | undefined;
    for (let i = 0; i < 20 && !spender; i++) {
        if (i > 0) await new Promise((resolve) => setTimeout(resolve, 500));
        const { vtxos } = await indexer.getVtxos({ outpoints: [{ txid: genesisTxid, vout: ctrlVout }] });
        spender = vtxos.find((coin) => coin.txid === genesisTxid && coin.vout === ctrlVout)?.arkTxId || undefined;
    }
    if (spender !== vaultTxid) throw new AuditError("genesis-ctrl-path", "CTRL did not move directly from genesis into the vault tx");

    const t1tx = await fetchTx(indexer, vaultTxid);
    const t1 = packetOf(t1tx);
    const ctrlGroups = t1?.groups.filter((group) => group.assetId?.toString() === assets.ctrl) ?? [];
    const [c1] = ctrlGroups;
    if (!t1 || ctrlGroups.length !== 1 || !c1 || c1.outputs.length !== 1 || c1.outputs[0]!.amount !== 1n) {
        throw new AuditError("vault-ctrl", "vault tx must hold CTRL in exactly one output");
    }
    const vaultOut = t1tx.getOutput(c1.outputs[0]!.vout);
    for (const id of [assets.yes, assets.no]) {
        const g = groupFor(t1, id);
        if (g && outSum(g) !== inSum(g)) throw new AuditError("vault-reissue", "vault tx must not change YES/NO supply");
    }
    return { seed, vaultOut };
}

type VersionedVaultTerms = VaultTerms & { vaultVersion: VaultVersion };

export async function identifyFundedVault(
    src: AuditSource, genesisTxid: string, vaultTxid: string, candidates: readonly VersionedVaultTerms[],
): Promise<VersionedVaultTerms> {
    const first = candidates[0];
    if (!first) throw new AuditError("vault-version", "no vault candidates provided");
    const { seed, vaultOut } = await fundingOf(src.indexer, first.assets, genesisTxid, vaultTxid);
    const script = vaultOut.script && hex.encode(vaultOut.script);
    const matches = candidates.filter((terms) => {
        assertAssetIds(terms.assets, genesisTxid);
        return script === hex.encode(marketContracts(src.ark, terms).vault.pkScript);
    });
    if (matches.length !== 1) {
        throw new AuditError("vault-version", matches.length ? "funded CTRL output matches multiple vault candidates" : "funded CTRL output matches no vault candidate");
    }
    const match = matches[0]!;
    vaultCollateral(seed, vaultOut.amount, match.unitSats);
    return match;
}

function vaultCollateral(seed: bigint, amount: bigint | undefined, unitSats: bigint): bigint {
    const baseSats = (amount ?? 0n) - seed * unitSats;
    if (baseSats < 330n) throw new AuditError("vault-collateral", "vault holds less than the seed collateral plus a carrier");
    return baseSats;
}

/**
 * Supply is fixed by T0 (CTRL=1, YES=NO=seed, controlled by CTRL) and CTRL must move straight into the vault
 * in T1 without reissuing YES/NO. After that only vault covenants can spend CTRL, so supply == locked sets.
 */
export async function auditGenesis(src: AuditSource, terms: VaultTerms, genesisTxid: string, vaultTxid: string): Promise<{ seed: bigint; baseSats: bigint }> {
    const { seed, vaultOut } = await fundingOf(src.indexer, terms.assets, genesisTxid, vaultTxid);
    const { vault } = marketContracts(src.ark, terms);
    if (!vaultOut.script || hex.encode(vaultOut.script) !== hex.encode(vault.pkScript)) {
        throw new AuditError("vault-script", "CTRL output is not the vault script for these terms");
    }
    return { seed, baseSats: vaultCollateral(seed, vaultOut.amount, terms.unitSats) };
}
