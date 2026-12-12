import type { CertificateJson, MarketJson } from "../shared/api.js";
import { walletClaim } from "./walletClaim.js";

export interface SavedResult {
    status: "signed" | "delivered";
    certificate: Pick<CertificateJson, "signer" | "signature" | "outcome">;
}

type ResultAction = "conflict" | "result" | "upcoming" | "closing" | "fallback" | "delivery" | "settling";
export type MarketAction = { market: MarketJson } & (
    { kind: ResultAction; time: number } |
    { kind: "payout"; claim: NonNullable<ReturnType<typeof walletClaim>> }
);

const order = { result: 0, payout: 1, conflict: 2, delivery: 3, fallback: 4, closing: 5, settling: 6, upcoming: 7 };

export function marketActions(
    markets: Iterable<MarketJson>, now: number, walletKeys: ReadonlySet<string>,
    signed: ReadonlyMap<string, SavedResult>, assets?: ReadonlyMap<string, bigint>,
): MarketAction[] {
    const actions: MarketAction[] = [];
    for (const market of markets) {
        const { terms, vault, status, resolution } = market;
        if (!terms || status === "hidden" || status === "failed" || status === "activating") continue;
        const claim = walletClaim(market, assets);
        if (claim && claim.payout > 0n) actions.push({ market, kind: "payout", claim });
        if (market.kind !== "custom" || market.oracle.policy !== "external-key" || terms.price ||
            !terms.oracleKeys.some(key => walletKeys.has(key))) continue;

        const close = Number(terms.closeAtUnix) * 1000;
        const fallback = new Date(Number(terms.timeoutAtUnix) * 1000).getTime();
        const saved = signed.get(market.id);
        const recorded = resolution.certificate;
        const local = saved?.certificate;
        const different = local && ((vault.outcome && vault.outcome !== local.outcome) ||
            (recorded && (recorded.outcome !== local.outcome || (recorded.signer === local.signer && recorded.signature !== local.signature))));
        if (different || (resolution.status === "conflicting-certificates" && vault.phase === "open")) {
            actions.push({ market, kind: "conflict", time: close });
            continue;
        }
        if (saved?.status === "signed" && local && (recorded?.signer !== local.signer || recorded.signature !== local.signature)) {
            actions.push({ market, kind: "delivery", time: close });
            continue;
        }
        if (vault.phase !== "open" || status === "resolved") continue;
        if ((recorded && walletKeys.has(recorded.signer)) || saved || status === "resolving" || resolution.status === "certified") {
            actions.push({ market, kind: "settling", time: close });
            continue;
        }
        if (!Number.isSafeInteger(close) || close <= 0 || close !== Date.parse(market.closeAt)) continue;
        if (close > now) actions.push({ market, kind: "upcoming", time: close });
        else if (fallback > 0 && fallback <= now) actions.push({ market, kind: "fallback", time: fallback });
        else if (status === "closed") actions.push({ market, kind: "result", time: fallback > close ? fallback : Infinity });
        else actions.push({ market, kind: "closing", time: close });
    }
    return actions.sort((a, b) => {
        if (a.kind === "payout" && b.kind === "payout" && a.claim.payout !== b.claim.payout) {
            return a.claim.payout > b.claim.payout ? -1 : 1;
        }
        return order[a.kind] - order[b.kind] ||
            ("time" in a && "time" in b ? a.time - b.time : 0) || a.market.id.localeCompare(b.market.id);
    });
}
