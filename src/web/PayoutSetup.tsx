import { useEffect, useId, useRef, useState } from "react";
import { CARRIER_SATS } from "../core/actions.js";
import type { MarketJson } from "../shared/api.js";
import { enc } from "./api.js";
import { canEnablePayout, enableAutomaticPayout, payoutReview } from "./chain.js";
import { useApp } from "./ctx.js";
import { n, sats, short } from "./format.js";
import { ActionStatus, Link, Txid, useAction } from "./ui.js";
import "./payout-setup.css";

type SetupProps = { market: MarketJson; onChange(): void; showMarket?: boolean };

export function PayoutSetup(props: SetupProps) {
    const { session, holdings, config } = useApp();
    const market = props.market;
    if (!session || !holdings || !market.terms || !canEnablePayout(market, config)) return null;
    const position = payoutReview(holdings.assets, market);
    if (!position) return null;
    return <Setup key={[session.script, market.id, position.yes, position.no, position.reuseReserve].join("/")}
        {...props} position={position} />;
}

function Setup({ market, onChange, showMarket, position }: SetupProps & { position: NonNullable<ReturnType<typeof payoutReview>> }) {
    const { yes, no, reuseReserve } = position;
    const { session, chain, refreshHoldings, holdingsError, config } = useApp();
    const [review, setReview] = useState(false);
    const title = useId();
    const details = useId();
    const summary = useRef<HTMLDivElement>(null);
    const start = useRef<HTMLButtonElement>(null);
    const opened = useRef(false);
    useEffect(() => {
        if (review) summary.current?.focus({ preventScroll: true });
        else if (opened.current) start.current?.focus({ preventScroll: true });
        opened.current = review;
    }, [review]);
    const act = useAction();
    if (!session) return null;
    const shares = [yes ? n(yes) + " " + market.outcomes[0] : null, no ? n(no) + " " + market.outcomes[1] : null]
        .filter(Boolean).join(" + ");
    const enable = () => act.run(async step => {
        if (!chain || holdingsError) return null;
        try {
            const result = await enableAutomaticPayout(chain, session, config, market, position, step);
            return <>{result.confirmed ? "Automatic payout enabled." : "Transfer submitted. Check Pending in Portfolio."} <Txid txid={result.txid} /></>;
        } finally {
            await refreshHoldings();
            onChange();
        }
    });
    const blocked = !chain || !!holdingsError;
    return (
        <div className="payout-setup" data-review={review}>
            <div className="payout-setup-head">
                <div id={title}>
                    {showMarket && <Link to={"/markets/" + enc(market.id)}>{market.question}</Link>}
                    <p><strong>{shares}</strong> · {review ? "Move from wallet" : "In wallet"}</p>
                </div>
                {!review && <button ref={start} className="btn small" type="button" aria-describedby={title}
                    disabled={blocked} onClick={() => setReview(true)}>Set up automatic payout</button>}
            </div>
            {review && !act.done && (
                <div className="payout-review" role="group" aria-labelledby={title}>
                    <div className="payout-review-details" ref={summary} tabIndex={-1} id={details}>
                        <dl>
                            <div><dt>Refundable deposit</dt><dd>{sats(CARRIER_SATS)}</dd></div>
                            <div><dt>Paid to this wallet</dt><dd className="mono" title={session.address}>{short(session.address)}</dd></div>
                        </dl>
                        <p>{reuseReserve ? `Uses the ${sats(CARRIER_SATS)} already reserved for your shares.`
                            : `Uses ${sats(CARRIER_SATS)} of your available balance. Your other tokens keep their wallet reserve.`}</p>
                        <p>Move all shares shown here. Your deposit and any winnings return after settlement, even while you’re offline.</p>
                        <p>{market.status === "open" ? "To sell before close, withdraw these shares in Portfolio first." : "You can withdraw in Portfolio before payout."}</p>
                    </div>
                    <div className="payout-setup-actions">
                        <button className="btn small primary" type="button" aria-describedby={title + " " + details}
                            disabled={blocked || act.busy} onClick={() => void enable()}>Enable automatic payout</button>
                        <button className="btn small" type="button" disabled={act.busy} onClick={() => setReview(false)}>Keep in wallet</button>
                    </div>
                </div>
            )}
            {blocked && <p className="muted small">Reconnect your wallet and refresh its balance to continue.</p>}
            {review && <ActionStatus s={act} />}
        </div>
    );
}
