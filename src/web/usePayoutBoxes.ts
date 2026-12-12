import { useEffect } from "react";
import type { BoxJson, MarketJson } from "../shared/api.js";
import { api, useLive } from "./api.js";
import type { Session } from "./chain.js";
import { useAsync } from "./ui.js";

export function usePayoutBoxes(session: Session, scope: { market: MarketJson } | { index: Map<string, MarketJson> | null; deposits: number }) {
    const market = "market" in scope ? scope.market : null;
    const boxes = useAsync(async () => {
        const { boxes } = await api<{ boxes: BoxJson[] }>("/api/boxes?ownerScript=" + session.script);
        return boxes.filter(b => !market || b.marketId === market.id);
    }, [session.script, market, "deposits" in scope ? scope.deposits : 0]);
    useLive(() => { if (!market) boxes.reload(); });
    const data = boxes.data?.filter(b => b.ownerScript === session.script && (!market || market.id === b.marketId));
    const awaitingPayment = data?.some(b => b.coins.length && (
        "index" in scope ? scope.index?.get(b.marketId) : scope.market
    )?.vault.phase === "resolved");
    useEffect(() => {
        if (!awaitingPayment || boxes.loading) return;
        const timer = setTimeout(boxes.reload, 10_000);
        return () => clearTimeout(timer);
    }, [awaitingPayment, boxes.loading, boxes.reload]);
    return { ...boxes, data };
}
