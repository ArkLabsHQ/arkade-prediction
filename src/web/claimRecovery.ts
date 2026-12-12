import { manualReceipt } from "../core/manualReceipt.js";
import type { ConfigJson, MarketJson } from "../shared/api.js";
import { api, enc } from "./api.js";
import type { Chain } from "./chain.js";
import { readLog, updateLog, type LogEntry } from "./txlog.js";
import { verifiedTerms } from "./verify.js";

export function pendingClaim(e: LogEntry) {
    return e.kind === "redeem" && !!e.txid && ["submitting", "accepted", "uncertain"].includes(e.status);
}

export function pausedClaim(e: LogEntry) {
    return e.kind === "redeem" && !!e.txid && e.status === "dismissed";
}

export function setClaimPaused(script: string, entry: LogEntry, paused: boolean) {
    const current = readLog(script).find(e => e.id === entry.id);
    if (!current || current.txid !== entry.txid || current.marketId !== entry.marketId) return false;
    if (paused ? !pendingClaim(current) || current.status === "accepted" : !pausedClaim(current)) return false;
    updateLog(script, current.id, { status: paused ? "dismissed" : "uncertain" });
    return true;
}

export function missingClaimDetails(e: LogEntry) {
    return e.kind === "redeem" && e.status === "confirmed" && (!e.sats || !e.qty);
}

export function confirmedClaims(log: LogEntry[]) {
    const receipts = new Map<string, LogEntry>();
    for (const e of log) {
        if (e.kind !== "redeem" || e.status !== "confirmed") continue;
        const id = e.txid ?? e.id;
        const prev = receipts.get(id);
        if (!prev || (!prev.redemption && e.redemption) || (missingClaimDetails(prev) && !missingClaimDetails(e))) receipts.set(id, e);
    }
    return [...receipts.values()];
}

const inFlight = new Set<string>();
export async function withClaimLock<T>(script: string, marketId: string, submit: () => Promise<T>): Promise<T> {
    const name = "apm.redeem." + script + "." + marketId;
    const run = async () => {
        if (readLog(script).some(e => e.marketId === marketId && pendingClaim(e))) {
            throw new Error("Check the original claim in Portfolio before collecting again.");
        }
        return submit();
    };
    const busy = "This wallet is already collecting this payout.";
    if (inFlight.has(name)) throw new Error(busy);
    inFlight.add(name);
    try {
        if (!globalThis.navigator?.locks) return await run();
        return await navigator.locks.request(name, { ifAvailable: true }, async lock => {
            if (!lock) throw new Error(busy);
            return run();
        });
    } finally {
        inFlight.delete(name);
    }
}

export async function checkManualClaim(chain: Chain, config: ConfigJson, script: string, entry: LogEntry) {
    const { marketId, txid, outcome } = entry;
    if (entry.kind !== "redeem" || !marketId || !/^[a-f0-9]{32}$/.test(marketId) ||
        !txid || !/^[a-f0-9]{64}$/.test(txid) || !outcome) return false;
    const market = await api<MarketJson>("/api/markets/" + enc(marketId), { signal: AbortSignal.timeout(15_000) });
    if (market.id !== marketId || market.vault.phase !== "resolved" || market.vault.outcome !== outcome) return false;
    const terms = await verifiedTerms(chain, config, market);
    const receipt = await manualReceipt(chain, terms, outcome, script, txid);
    if (!receipt || receipt.txid !== txid) return false;

    const current = readLog(script).find(e => e.id === entry.id);
    if (!current || current.kind !== "redeem" || current.txid !== txid || current.marketId !== marketId ||
        current.outcome !== outcome || (!pendingClaim(current) && current.status !== "confirmed")) return false;
    const { yes, no, payout } = receipt;
    updateLog(script, entry.id, {
        status: "confirmed", error: undefined, qty: String(yes + no), sats: String(payout),
        redemption: { yes: String(yes), no: String(no) },
    });
    return true;
}
