import { base64, hex } from "@scure/base";
import type { Ctx } from "../core/actions.js";
import { hasIndexedOutput } from "../core/confirmation.js";
import type { Chain, Session } from "./chain.js";
import type { CreateDraft } from "./creation.js";
import type { LogEntry } from "./txlog.js";

export const canList = (d: CreateDraft, now: number) => Number(d.definition.closeAtUnix) >= now / 1000 + 60;

export type CreationStep = "genesis" | "vault";
export interface Submission {
    kind: CreationStep;
    txid: string;
    sealed?: { iv: string; ciphertext: string };
}

export function pendingStep(draft: CreateDraft, log: LogEntry[]): Submission | undefined {
    const { pending, genesisTxid, vaultTxid } = draft;
    if ((vaultTxid && !genesisTxid) || (pending && (vaultTxid || pending.kind !== (genesisTxid ? "vault" : "genesis")))) {
        throw new Error("The draft has inconsistent funding records.");
    }
    const ids = (kind: CreationStep) => {
        const saved = kind === "vault" ? vaultTxid : genesisTxid;
        const submitted = log.filter(e => e.marketId === draft.marketId && e.kind === kind && e.txid).map(e => e.txid!);
        if (saved) submitted.push(saved);
        if (pending?.kind === kind) submitted.push(pending.txid);
        if (new Set(submitted).size > 1 || submitted.some(id => !/^[0-9a-f]{64}$/.test(id))) {
            throw new Error("Conflicting creation transactions. Keep the saved draft and check wallet activity.");
        }
        return submitted[0];
    };
    const genesis = ids("genesis");
    const vault = ids("vault");
    if (vault && !genesis) throw new Error("The share transaction is missing from this draft.");
    if (pending) return pending;
    if (!genesisTxid && genesis) return { kind: "genesis", txid: genesis };
    if (!vaultTxid && vault) return { kind: "vault", txid: vault };
}

const utf8 = new TextEncoder();
function context(draft: CreateDraft, script: string, pending: Submission) {
    const { pending: _, ...terms } = draft;
    return utf8.encode(JSON.stringify(["apm.create.finalize.v1", script, terms, pending.kind, pending.txid]));
}

export function trackSubmission(
    ctx: Ctx, session: Session, draft: CreateDraft, kind: CreationStep, persist: (pending: Submission) => void,
): Ctx {
    let submitted: string | undefined;
    return {
        ...ctx,
        beforeSubmit: async pending => {
            if (!canList(draft, Date.now())) throw new Error("The close time is too near to submit a transaction.");
            if (kind === "vault" && !pending.inputs.includes(draft.genesisTxid + ":0")) {
                throw new Error("Vault funding requires the original share transaction.");
            }
            await ctx.beforeSubmit?.(pending);
            submitted = pending.txid;
            persist({ kind, txid: submitted });
        },
        beforeFinalize: async ({ txid, checkpoints }) => {
            if (!submitted || txid !== submitted || !checkpoints.length) throw new Error("Unexpected market transaction.");
            const iv = crypto.getRandomValues(new Uint8Array(12));
            const additionalData = context(draft, session.script, { txid, kind });
            const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData }, session.keystore.key,
                utf8.encode(JSON.stringify(checkpoints)));
            persist({ kind, txid, sealed: { iv: hex.encode(iv), ciphertext: base64.encode(new Uint8Array(encrypted)) } });
            if (kind === "vault" && !canList(draft, Date.now())) throw new Error("The close time is too near to finalize funding.");
            await ctx.beforeFinalize?.({ txid, checkpoints });
        },
    };
}

export async function finishSubmission(chain: Chain, session: Session, draft: CreateDraft, pending: Submission) {
    const { txid, sealed } = pending;
    if (await hasIndexedOutput(chain.indexer, txid)) return;
    if (!sealed) throw new Error("The original transaction is still unconfirmed. Check again before continuing.");
    if (pending.kind === "vault" && !canList(draft, Date.now())) {
        throw new Error("The close time is too near to finalize funding. Check wallet activity for the original transaction.");
    }
    let checkpoints: string[];
    try {
        const iv = new Uint8Array(hex.decode(sealed.iv));
        const additionalData = context(draft, session.script, pending);
        const data = await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData }, session.keystore.key,
            new Uint8Array(base64.decode(sealed.ciphertext)));
        checkpoints = JSON.parse(new TextDecoder().decode(data));
    } catch {
        throw new Error("Reopen the original wallet and unchanged draft to finish this transaction.");
    }
    // Only finalize an already signed transaction. A lost reply can also mean it was finalized elsewhere.
    try {
        await chain.arkProvider.finalizeTx(txid, checkpoints);
    } catch {
        if (!await hasIndexedOutput(chain.indexer, txid)) throw new Error("Could not confirm the original transaction. Keep this draft and check again.");
    }
}
