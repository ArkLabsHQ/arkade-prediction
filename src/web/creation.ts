import { hex } from "@scure/base";
import { CARRIER_SATS, issueMarketAssets, openVault, type Ctx } from "../core/actions.js";
import { auditGenesis, identifyFundedVault } from "../core/audit.js";
import { hasIndexedOutput } from "../core/confirmation.js";
import { verifyDraftIssuance } from "../core/creationAudit.js";
import { bindingOf, type MarketDefinition } from "../core/definition.js";
import { oracleSlots, type MarketAssets, type VaultTerms } from "../core/market.js";
import { termsToJson, type ConfigJson, type CreateMarketRequest, type MarketJson } from "../shared/api.js";
import { ApiError, api, enc } from "./api.js";
import { logged, waitFor, type Chain, type Session } from "./chain.js";
import { canList, finishSubmission, pendingStep, trackSubmission, type CreationStep, type Submission } from "./creationRecovery.js";
import { readLog, updateLog } from "./txlog.js";
import { verifiedTerms } from "./verify.js";

export const VAULT_BASE_SATS = CARRIER_SATS;
export const MAX_SETS = 1000n;

/** Everything needed to resume a half-finished creation after a reload or failure. */
export interface CreateDraft {
    vaultVersion?: 1 | 2 | 3;
    marketId: string;
    network: string;
    deploymentId?: string;
    pending?: Submission;
    definition: Omit<MarketDefinition, "outcomes" | "source"> & { outcomes: [string, string] };
    oracleKey: string;
    unitSats: string;
    exitDelaySeconds: string;
    genesisTxid?: string;
    assets?: MarketAssets;
    vaultTxid?: string;
}

const draftKey = (script: string) => `apm.createDraft.${script}`;
export const loadDraft = (script: string): CreateDraft | null => JSON.parse(localStorage.getItem(draftKey(script)) ?? "null") as CreateDraft | null;
export const saveDraft = (script: string, d: CreateDraft) => localStorage.setItem(draftKey(script), JSON.stringify(d));
export const clearDraft = (script: string) => localStorage.removeItem(draftKey(script));

export function draftTerms(chain: Chain, d: CreateDraft, assets: MarketAssets): VaultTerms {
    const vaultVersion = d.vaultVersion ?? 3;
    const unitSats = BigInt(d.unitSats);
    const oracleKeys = oracleSlots([hex.decode(d.oracleKey)], 1);
    const binding = bindingOf({
        vaultVersion, network: d.network, arkSigner: chain.ark.serverKey, emulatorSigner: chain.ark.emulatorKey, marketId: d.marketId,
        definition: { ...d.definition, source: null }, unitSats, assets, oracleKeys: oracleKeys.map((k) => hex.encode(k)), oracleThreshold: 1, oracleEpoch: 1,
    });
    return {
        vaultVersion, assets, unitSats, capSats: (vaultVersion === 3 ? VAULT_BASE_SATS : 1000n) + MAX_SETS * unitSats, oracleKeys, oracleThreshold: 1, binding,
        closeAt: BigInt(d.definition.closeAtUnix), timeoutAt: BigInt(d.definition.timeoutAtUnix), exitDelaySeconds: BigInt(d.exitDelaySeconds),
    };
}

export function readDraft(script: string): CreateDraft | null {
    const draft = loadDraft(script);
    if (draft === null) return null;
    const validTime = (value: string) => /^\d+$/.test(value) && Number(value) <= 8_640_000_000_000;
    if (!/^[0-9a-f]{32}$/.test(draft.marketId) || typeof draft.network !== "string" || typeof draft.definition?.question !== "string" ||
        typeof draft.definition.rules !== "string" || typeof draft.oracleKey !== "string" || !Array.isArray(draft.definition.outcomes) ||
        !draft.definition.outcomes.every(label => typeof label === "string") || draft.definition.outcomes.length !== 2 ||
        !/^\d+$/.test(draft.unitSats) || !validTime(draft.definition.closeAtUnix) || !validTime(draft.definition.timeoutAtUnix)) {
        throw new Error("Invalid saved draft.");
    }
    const pending = pendingStep(draft, readLog(script));
    return pending ? { ...draft, pending } : draft;
}

async function published(id: string) {
    try {
        return await api<MarketJson>("/api/markets/" + enc(id));
    } catch (error) {
        if (error instanceof ApiError && error.status === 404) return null;
        throw error;
    }
}

export async function runCreate(
    chain: Chain, s: Session, config: ConfigJson, draft: CreateDraft, checkOnly: boolean, step: (msg: string) => void,
): Promise<MarketJson | null> {
    let d = draft;
    if (d.network !== config.network || (d.deploymentId && d.deploymentId !== config.deploymentId)) {
        throw new Error("Open this draft on the original deployment.");
    }
    const assertCurrent = () => {
        if (JSON.stringify(loadDraft(s.script)) !== JSON.stringify(d)) {
            throw new Error("The draft changed in another tab. Reopen Create to check the latest progress.");
        }
    };
    const persist = (next: CreateDraft) => {
        assertCurrent();
        saveDraft(s.script, next);
        d = next;
    };
    const track = (ctx: Ctx, kind: CreationStep) => trackSubmission(ctx, s, d, kind, pending => persist({ ...d, pending }));
    const name = d.definition.question.slice(0, 60);
    const ensureTime = () => {
        if (!canList(d, Date.now())) throw new Error("The close time is too near to publish. The vault was not funded.");
    };
    const confirmStep = (kind: CreationStep, txid: string) => {
        const entry = readLog(s.script).find(e => e.kind === kind && e.marketId === d.marketId && e.txid === txid);
        if (entry && entry.status !== "confirmed") updateLog(s.script, entry.id, { status: "confirmed", error: undefined });
    };
    assertCurrent();
    const pending = pendingStep(d, readLog(s.script));
    if (pending) {
        step(pending.kind === "genesis" ? "Checking the original share transaction" : "Checking the original vault transaction");
        await finishSubmission(chain, s, d, pending);
        await waitFor(() => hasIndexedOutput(chain.indexer, pending.txid), 12_000, "the original transaction");
        if (pending.kind === "genesis") {
            const assets = await verifyDraftIssuance(chain.indexer, pending.txid, d.marketId, s.script);
            persist({ ...d, genesisTxid: pending.txid, assets, pending: undefined });
            confirmStep("genesis", pending.txid);
            return null;
        }
    }
    if (!d.genesisTxid) {
        if (checkOnly) return null;
        ensureTime();
        step("Issuing one share of each outcome");
        const g = await logged(chain, s, { kind: "genesis", label: "Issue assets: " + name, marketId: d.marketId },
            ctx => issueMarketAssets(track(ctx, "genesis"), s.party, d.marketId, 1n).then(r => ({ ...r, txid: r.genesisTxid })));
        persist({ ...d, genesisTxid: g.genesisTxid, assets: g.assets, pending: undefined });
    }
    const genesisTxid = d.genesisTxid!;
    if (!d.assets || (!d.vaultTxid && !pending && !checkOnly)) {
        step("Checking your issued shares");
        await waitFor(() => hasIndexedOutput(chain.indexer, genesisTxid), 12_000, "the original share transaction");
        const assets = await verifyDraftIssuance(chain.indexer, genesisTxid, d.marketId, s.script);
        persist({ ...d, assets });
        confirmStep("genesis", genesisTxid);
    }
    const assets = d.assets!;
    const originalVault = pending?.kind === "vault" ? pending.txid : d.vaultTxid;
    const terms = originalVault && d.vaultVersion === undefined
        ? await identifyFundedVault(chain, genesisTxid, originalVault, ([1, 2] as const).map(vaultVersion =>
            ({ ...draftTerms(chain, { ...d, vaultVersion }, assets), vaultVersion })))
        : draftTerms(chain, d, assets);
    if (originalVault) {
        step("Verifying the funded vault");
        const { seed, baseSats } = await auditGenesis(chain, terms, genesisTxid, originalVault);
        if (pending && (seed !== 1n || (terms.vaultVersion === 3 && baseSats !== VAULT_BASE_SATS))) {
            throw new Error("The indexed collateral does not match the saved draft.");
        }
        if (pending) persist({ ...d, vaultTxid: originalVault, pending: undefined });
        confirmStep("vault", originalVault);
    } else {
        if (checkOnly) return null;
        ensureTime();
        if (terms.timeoutAt === 0n) throw new Error("This unfinished market needs a fallback time. The vault was not funded.");
        step("Waiting for your shares to reach the wallet");
        await waitFor(async () => {
            const original = (await s.party.coins()).find(c => c.assets?.some(a => a.assetId === assets.ctrl));
            if (!original) return false;
            if (original.txid !== genesisTxid || original.vout !== 0) {
                throw new Error("The original shares have moved. Check wallet activity before continuing.");
            }
            return true;
        }, 90_000, "the issued shares");
        assertCurrent();
        ensureTime();
        step("Funding the market vault");
        const v = await logged(chain, s, { kind: "vault", label: "Open vault: " + name, marketId: d.marketId, sats: String(VAULT_BASE_SATS + terms.unitSats) },
            ctx => openVault(track(ctx, "vault"), s.party, terms, 1n, VAULT_BASE_SATS));
        persist({ ...d, vaultVersion: 3, vaultTxid: v.txid, pending: undefined });
    }
    const vaultTxid = d.vaultTxid!;
    step("Checking publication");
    let market = originalVault ? await published(d.marketId) : null;
    if (!market) {
        if (!canList(d, Date.now())) throw new Error("This funded draft is not listed. Its close time has passed or is too near to publish.");
        const req: CreateMarketRequest = {
            ...d.definition, oracle: { policy: "external-key", keys: [d.oracleKey], threshold: 1 }, marketId: d.marketId,
            genesisTxid, vaultTxid, terms: termsToJson(terms),
        };
        assertCurrent();
        step("Publishing the funded market");
        try {
            market = await api<MarketJson>("/api/markets", { body: req });
        } catch (error) {
            market = await published(d.marketId);
            if (!market) throw error;
        }
    }
    if (market.genesisTxid !== genesisTxid || market.vaultTxid !== vaultTxid || market.id !== d.marketId ||
        market.terms?.binding !== hex.encode(terms.binding)) {
        throw new Error("The published market does not match your saved transactions. Your draft has been kept.");
    }
    await verifiedTerms(chain, config, market);
    assertCurrent();
    confirmStep("vault", vaultTxid);
    clearDraft(s.script);
    return market;
}
