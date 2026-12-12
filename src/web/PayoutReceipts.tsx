import { useEffect, useEffectEvent, useId, useRef, useState } from "react";
import type { BoxJson, MarketJson } from "../shared/api.js";
import { enc } from "./api.js";
import type { Session } from "./chain.js";
import { useApp } from "./ctx.js";
import { n, sats } from "./format.js";
import { PayoutProgress } from "./PayoutProgress.js";
import { payoutProofKey, schedulePayoutCheck, verifyPayouts } from "./payoutHistory.js";
import { Link, Txid } from "./ui.js";
import "./payout-receipts.css";

type Result = Awaited<ReturnType<typeof verifyPayouts>>;
type Receipt = Result["receipts"][number];

function receiptStatus(result: Result | undefined, checking: boolean, failed: boolean, connected: boolean) {
    if (checking) return "Checking payout transactions…";
    if (failed) return "Could not verify payouts. Try again.";
    if (!result) return connected ? "Check payout transactions for this wallet." : "Arkade is unavailable for payout verification.";
    const count = result.receipts.length;
    if (count === 0) return result.incomplete > 0 ? "Payout proof is unavailable. Try again." : "No payout receipts found.";
    return count + (count === 1 ? " payout verified" : " payouts verified");
}

type Props = { box: BoxJson; session: Session; market: MarketJson; onMarket?: boolean };

export function PayoutReceipts(props: Props) {
    return <History key={payoutProofKey(props.session, props.market, props.box)} {...props} />;
}

function History({ box, session, market, onMarket }: Props) {
    const { chain, config } = useApp();
    const marketLink = useId();
    const status = useId();
    const root = useRef<HTMLDivElement>(null);
    const [request, setRequest] = useState(0);
    const [proof, setProof] = useState<{ request: number; result?: Result; failed?: boolean }>();

    useEffect(() => {
        const node = root.current;
        if (!node || request) return;
        const start = () => setRequest(n => n || 1);
        if (!globalThis.IntersectionObserver) return start();
        const observer = new IntersectionObserver(entries => {
            if (entries.some(e => e.isIntersecting)) start();
        }, { rootMargin: "160px" });
        observer.observe(node);
        return () => observer.disconnect();
    }, [request]);

    const check = useEffectEvent(() => verifyPayouts(chain!, config, session, market, box));
    useEffect(() => {
        if (!chain || !request) return;
        let current = true;
        void schedulePayoutCheck(async () => {
            if (!current) return;
            try {
                const result = await check();
                if (current) setProof({ request, result });
            } catch {
                if (current) setProof({ request, failed: true });
            }
        });
        return () => { current = false; };
    }, [chain, request]);

    const checking = !!chain && request > 0 && proof?.request !== request;
    const result = proof?.request === request ? proof.result : undefined;
    const failed = !!proof?.failed && proof.request === request;
    const receipts = result?.receipts ?? [];
    const incomplete = result?.incomplete ?? 0;
    const verified = receipts.length > 0 && !checking && !failed;
    const retry = failed || (result !== undefined && (receipts.length === 0 || incomplete > 0));
    if (box.coins.length && !receipts.length && !failed && !incomplete) {
        return <div ref={root} className="payout-awaiting" />;
    }
    const action = checking ? "Verifying…" : retry ? "Retry verification" : result ? "Verify again" : "Verify payouts";

    return (
        <div className="payout-receipts" ref={root}>
            <div className="payout-receipts-head">
                <div>
                    <div className="payout-market-name" id={marketLink}>
                        {onMarket ? "Automatic payout" : <Link to={"/markets/" + enc(market.id)}>{market.question}</Link>}
                    </div>
                    <p className="payout-receipts-status" data-verified={verified} id={status} role="status">
                        {receiptStatus(result, checking, failed, !!chain)}
                    </p>
                </div>
                <button className="btn small" type="button" aria-disabled={checking || !chain} aria-describedby={marketLink + " " + status}
                    onClick={() => { if (!checking && chain) setRequest(n => n + 1); }}>
                    {action}
                </button>
            </div>
            {!box.coins.length && <PayoutProgress paid={verified && incomplete === 0} />}
            {incomplete > 0 && receipts.length > 0 && (
                <p className="payout-receipts-unavailable">
                    Proof unavailable for {n(incomplete)} {incomplete === 1 ? "additional receipt" : "additional receipts"}.
                </p>
            )}
            {receipts.length > 0 && (
                <ul className="payout-receipts-list" aria-label="Verified payout receipts">
                    {receipts.map(receipt => <PayoutReceipt key={receipt.txid} receipt={receipt} market={market} />)}
                </ul>
            )}
        </div>
    );
}

function PayoutReceipt({ receipt, market }: { receipt: Receipt; market: MarketJson }) {
    const shares = [receipt.yes > 0n ? n(receipt.yes) + " " + market.outcomes[0] : null,
        receipt.no > 0n ? n(receipt.no) + " " + market.outcomes[1] : null].filter(Boolean).join(" · ");

    return (
        <li className="payout-receipt">
            <dl className="payout-receipt-values">
                <div className="payout-receipt-total">
                    <dt>Received</dt>
                    <dd><strong>{sats(receipt.payout + receipt.deposit)}</strong></dd>
                </div>
                <div>
                    <dt>Winnings</dt>
                    <dd>{sats(receipt.payout)}</dd>
                </div>
                <div>
                    <dt>Deposit returned</dt>
                    <dd>{sats(receipt.deposit)}</dd>
                </div>
                <div>
                    <dt>Shares</dt>
                    <dd>{shares}</dd>
                </div>
                <div>
                    <dt>Transaction</dt>
                    <dd><Txid txid={receipt.txid} /></dd>
                </div>
            </dl>
        </li>
    );
}
