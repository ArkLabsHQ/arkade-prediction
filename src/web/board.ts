import type { MarketJson } from "../shared/api.js";
import { canTradeMarket } from "./marketStatus.js";

export function marketView(m: MarketJson, now: number) {
    if (m.vault.phase === "resolved" && m.vault.outcome && m.terms) return "results";
    if (canTradeMarket(m, now)) return "open";
    if (["activating", "failed", "hidden"].includes(m.status)) return "other";
    return "waiting";
}

export function liveWindow(m: MarketJson, now: number) {
    if (!canTradeMarket(m, now)) return false;
    const p = m.terms?.price;
    if (p?.kind === "updown") return Number(p.startAtMs) <= now && now < Number(p.endAtMs);
    return !!m.source?.startsAt && Date.parse(m.source.startsAt) <= now;
}

export function compareMarkets(a: MarketJson, b: MarketJson, now: number) {
    const rank = { open: 0, waiting: 1, results: 2, other: 3 };
    const x = rank[marketView(a, now)], y = rank[marketView(b, now)];
    return x - y || (Date.parse(a.closeAt) - Date.parse(b.closeAt)) * (x === 0 ? 1 : -1) || a.id.localeCompare(b.id);
}

export function boardPrice(m: Pick<MarketJson, "book" | "source" | "outcomes" | "terms">, side: 0 | 1) {
    const ask = m.book[side === 0 ? "yes" : "no"].ask;
    const unit = Number(m.terms?.unitSats);
    if (ask && unit > 0) return { ask, fraction: Number(ask) / unit, reference: null };
    const reference = m.source?.referencePrices?.find(r => r.outcome === m.outcomes[side])?.price;
    const fraction = Number(reference);
    if (reference?.trim() && fraction >= 0 && fraction <= 1) return { ask: null, fraction, reference };
    return { ask: null, fraction: null, reference: null };
}
