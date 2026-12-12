import { useCallback, useSyncExternalStore } from "react";
import type { CertificateJson, Outcome, PostOfferRequest } from "../shared/api.js";

export type ActionKind = "buy" | "sell" | "mint" | "merge" | "post" | "cancel" | "redeem" | "autopay" | "withdraw" | "genesis" | "vault" | "resolve" | "attest";

/**
 * signing: built, not yet handed to Arkade. submitting: txid known, submission in flight.
 * accepted: Arkade answered with the txid. confirmed: the indexer serves its output.
 * uncertain: submission errored after the txid was fixed, so it may still have landed.
 * unregistered: an order is funded but the server has not indexed it yet.
 */
export type LogStatus = "signing" | "submitting" | "accepted" | "confirmed" | "uncertain" | "failed" | "unregistered" | "cancelled" | "dismissed" | "signed" | "delivered";

export interface LogEntry {
    id: string;
    at: string;
    kind: ActionKind;
    label: string;
    marketId: string | null;
    status: LogStatus;
    outcome?: Outcome | "invalid";
    txid?: string;
    qty?: string;
    /** Sats paid (buy, mint, buy order lock) or received (sell, merge, redeem). */
    sats?: string;
    error?: string;
    result?: { network: string; deploymentId: string; binding: string; certificate: CertificateJson };
    post?: PostOfferRequest;
    redemption?: { yes: string; no: string };
    deposit?: { script: string; assets: { assetId: string; amount: string }[] };
    autoList?: boolean;
    returnOnly?: boolean;
    returnTxid?: string;
}

export const PENDING: LogStatus[] = ["signing", "submitting", "accepted", "uncertain", "unregistered", "signed"];

const keyOf = (script: string) => `apm.log.${script}`;
const EMPTY: LogEntry[] = [];
const listeners = new Map<string, Set<() => void>>();
const cache = new Map<string, { raw: string | null; entries: LogEntry[] }>();

function snapshot(script: string) {
    const raw = localStorage.getItem(keyOf(script));
    const previous = cache.get(script);
    if (previous?.raw === raw) return previous.entries;
    const entries: unknown = raw === null ? EMPTY : JSON.parse(raw);
    if (!Array.isArray(entries) || entries.some(e => !e || typeof e !== "object")) throw new Error("Wallet activity could not be read");
    cache.set(script, { raw, entries });
    return entries as LogEntry[];
}

export function readLog(script: string): LogEntry[] {
    try {
        return snapshot(script);
    } catch {
        return EMPTY;
    }
}

function write(script: string, entries: LogEntry[]) {
    const raw = JSON.stringify(entries);
    localStorage.setItem(keyOf(script), raw);
    cache.set(script, { raw, entries });
    listeners.get(script)?.forEach(listener => listener());
}

export function addLog(script: string, e: Omit<LogEntry, "id" | "at">): string {
    const id = crypto.randomUUID();
    write(script, [{ ...e, id, at: new Date().toISOString() }, ...snapshot(script)]);
    return id;
}

export function updateLog(script: string, id: string, patch: Partial<LogEntry>): void {
    const entries = snapshot(script);
    if (!entries.some(e => e.id === id)) throw new Error("Wallet activity entry is missing");
    write(script, entries.map(e => e.id === id ? { ...e, ...patch } : e));
}

export function useLog(script: string | undefined): LogEntry[] {
    const subscribe = useCallback((cb: () => void) => {
        if (!script) return () => {};
        const subscribers = listeners.get(script) ?? new Set();
        subscribers.add(cb);
        listeners.set(script, subscribers);
        const changed = (event: StorageEvent) => {
            if (event.key === null || event.key === keyOf(script)) cb();
        };
        window.addEventListener("storage", changed);
        return () => {
            window.removeEventListener("storage", changed);
            subscribers.delete(cb);
            if (!subscribers.size) listeners.delete(script);
        };
    }, [script]);
    return useSyncExternalStore(subscribe, () => script ? readLog(script) : EMPTY);
}
