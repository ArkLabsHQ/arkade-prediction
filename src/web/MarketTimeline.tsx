import { useId } from "react";
import type { MarketJson } from "../shared/api.js";
import { n, rel, when } from "./format.js";
import { canTradeMarket, marketPayout, marketTimelineState } from "./marketStatus.js";
import { useReviewTarget } from "./ui.js";
import "./timeline.css";

const STEPS = [
    ["listed", "Listed"], ["trading", "Trading"], ["result", "Result"], ["payouts", "Payouts"],
] as const;

export function TimelineSteps({ labels, active, kind }: { labels: string[]; active: number; kind: "market" | "payout" }) {
    return (
        <ol className={"timeline-steps " + kind + "-stages"} aria-label={kind === "market" ? "Market stages" : "Automatic payout progress"}>
            {labels.map((label, i) => (
                <li key={i} data-stage={i < active ? "done" : i === active ? "current" : "pending"} aria-current={i === active ? "step" : undefined}>
                    <span className="market-stage-dot" aria-hidden="true" />
                    {i < active && <span className="sr-only">Completed. </span>}
                    <span>{label}</span>
                </li>
            ))}
        </ol>
    );
}

export function MarketTimeline({ market, now, demoTicket }: { market: MarketJson; now: number; demoTicket?: boolean }) {
    const labelId = useId();
    const review = useReviewTarget("timeline");
    const state = marketTimelineState(market, now);
    const active = STEPS.findIndex(([id]) => id === state.step);
    const clocks: Array<[string, number]> = [["Scheduled close", Date.parse(market.closeAt)]];
    const price = market.terms?.price;
    if (price?.kind === "updown") {
        clocks.push(["Opening price", Number(price.startAtMs)], ["Closing price", Number(price.endAtMs)]);
    } else if (price?.kind === "threshold") {
        clocks.push(["Price observation", Number(price.settleAtMs)]);
    }
    const fallbackAt = Number(market.terms?.timeoutAtUnix) * 1000;
    if (fallbackAt > 0) clocks.push(["Split-payout fallback", fallbackAt]);
    const close = Date.parse(market.closeAt);
    return (
        <section className="market-timeline" ref={review} tabIndex={review ? -1 : undefined} aria-labelledby={labelId}>
            <div className="market-timeline-head">
                <h2 id={labelId}>Market timeline</h2>
                {canTradeMarket(market, now) && Number.isFinite(close) && (
                    <time className="market-countdown" dateTime={market.closeAt}>Closes {rel(market.closeAt, now)}</time>
                )}
            </div>
            <TimelineSteps labels={STEPS.map(([, label]) => label)} active={active} kind="market" />
            <div className="market-stage-note" role="status">
                <div key={state.title} className="market-stage-copy">
                    <p className="market-stage-title">{state.title}</p>
                    <p>{demoTicket && state.step === "payouts" ? "The race has settled. Your receipt shows the payout and returned deposit." : state.detail}</p>
                </div>
            </div>
            <dl className="market-clocks">
                {clocks.filter(([, at]) => Number.isFinite(new Date(at).getTime())).map(([label, at]) => {
                    const date = new Date(at);
                    return (
                        <div key={label}>
                            <dt>{label}</dt>
                            <dd><time dateTime={date.toISOString()}>{when(date)}</time></dd>
                        </div>
                    );
                })}
            </dl>
        </section>
    );
}

export function MarketPayout({ market }: { market: MarketJson }) {
    const labelId = useId();
    const payout = marketPayout(market);
    return (
        <section className="scoreboard market-payout" aria-labelledby={labelId}>
            <h2 id={labelId}>Payout per share</h2>
            {payout ? (
                <div className="quotes market-payout-quotes">
                    {(["yes", "no"] as const).map((outcome, i) => {
                        const share = payout[outcome];
                        const result = payout.outcome === "invalid" ? "Split payout" : payout.outcome === outcome ? "Winning outcome" : "Losing outcome";
                        return (
                            <div key={outcome} className={`quote-card ${i === 0 ? "a" : "b"}`} data-pays={share > 0n}>
                                <span className="olabel">{market.outcomes[i]}</span>
                                <div className="market-payout-amount"><strong className="big">{n(share)}</strong><span>sats</span></div>
                                <p className="market-payout-result">{result}</p>
                            </div>
                        );
                    })}
                </div>
            ) : <p className="muted small">Payout details are unavailable.</p>}
        </section>
    );
}