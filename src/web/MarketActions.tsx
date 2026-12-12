import { useEffect, useMemo, useState } from "react";
import type { MarketJson } from "../shared/api.js";
import { enc } from "./api.js";
import type { Holdings, Session } from "./chain.js";
import { useApp } from "./ctx.js";
import { pendingClaim } from "./claimRecovery.js";
import { n, sats, when } from "./format.js";
import { marketActions, type MarketAction, type SavedResult } from "./portfolioActions.js";
import { signedResult } from "./resolution.js";
import type { LogEntry } from "./txlog.js";
import { Link, Panel, Time } from "./ui.js";
import "./market-actions.css";

const states = {
    result: ["Result needed", "Review result"],
    upcoming: ["Upcoming decision", "View schedule"],
    closing: ["Checking close", "View schedule"],
    fallback: ["Fallback available", "Check status"],
    conflict: ["Results differ", "Compare results"],
    delivery: ["Delivery pending", "Check delivery"],
    settling: ["Awaiting settlement", "View result"],
    payout: ["Payout available", "Review payout"],
} as const;

function Detail({ action, now }: { action: MarketAction; now: number }) {
    const m = action.market;
    switch (action.kind) {
        case "payout": {
            const { yes, no } = action.claim;
            return <>{[yes ? n(yes) + " " + m.outcomes[0] : null, no ? n(no) + " " + m.outcomes[1] : null].filter(Boolean).join(" and ")} in your wallet</>;
        }
        case "upcoming": return <>Trading closes <Time t={m.closeAt} now={now} /> · {when(m.closeAt)}</>;
        case "result": return <>Trading closed <Time t={m.closeAt} now={now} />
            {Number.isFinite(action.time) && <> · 50/50 fallback <Time t={new Date(action.time)} now={now} /></>}</>;
        case "closing": return <>Waiting for the market to confirm the close.</>;
        case "fallback": return <>Both sides can receive half if the fallback settles first.</>;
        case "conflict": return <>The signed results or vault outcome disagree. Check the settlement details.</>;
        case "delivery": return <>Your signed decision is saved. Delivery retries while this wallet is open.</>;
        case "settling": return <>Check the signed result and the vault’s progress.</>;
    }
}

export function MarketActions({ session, index, holdings, log, now, refresh }: {
    session: Session; index: Map<string, MarketJson>; holdings?: Holdings; log: LogEntry[]; now: number; refresh(id: string): void;
}) {
    const { config } = useApp();
    const [expanded, setExpanded] = useState(false);
    const keys = useMemo(() => new Set([session.pubkey, ...Object.keys(session.keystore.secrets.oracleKeys)]), [session]);
    const signed = useMemo(() => {
        const states = new Map<string, SavedResult>();
        for (const e of log) {
            if (signedResult(e, config) && (e.status === "signed" || e.status === "delivered")) {
                states.set(e.marketId, { status: e.status, certificate: e.result.certificate });
            }
        }
        return states;
    }, [config, log]);
    const pending = useMemo(() => new Set(log.filter(pendingClaim).map(e => e.marketId)), [log]);
    const actions = marketActions(index.values(), now, keys, signed, holdings?.assets)
        .filter(a => a.kind !== "payout" || !pending.has(a.market.id));
    const waiting = actions.filter(a => a.kind === "closing" || a.kind === "settling").map(a => a.market.id).join(",");
    useEffect(() => {
        if (!waiting) return;
        const timer = setInterval(() => {
            for (const id of waiting.split(",")) refresh(id);
        }, 15_000);
        return () => clearInterval(timer);
    }, [waiting, refresh]);
    if (!actions.length) return null;
    return (
        <Panel title="Market actions" className="market-actions" actions={<span className="muted small">{n(actions.length)}</span>}>
            <ul className="market-actions-list">
                {(expanded ? actions : actions.slice(0, 3)).map(action => {
                    const { market, kind } = action;
                    const [status, link] = states[kind];
                    const active = kind === "result" || kind === "payout";
                    const target = kind === "payout" ? "payout" : kind === "fallback" ? "timeline"
                        : kind === "conflict" || kind === "settling" ? "settlement" : "result";
                    return (
                        <li key={market.id + kind} data-kind={kind}>
                            <div>
                                <div className="market-action-label">
                                    <span aria-hidden="true" />{status}
                                    {action.kind === "payout" && <strong>{sats(action.claim.payout)}</strong>}
                                </div>
                                <h3>{market.question}</h3>
                                <p><Detail action={action} now={now} /></p>
                            </div>
                            <Link className={"btn small" + (active ? " primary" : "")}
                                to={"/markets/" + enc(market.id) + "?review=" + target}>{link}</Link>
                        </li>
                    );
                })}
            </ul>
            {actions.length > 3 && <button className="btn small ghost" type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
                {expanded ? "Show fewer" : "Show all " + n(actions.length) + " actions"}
            </button>}
        </Panel>
    );
}
