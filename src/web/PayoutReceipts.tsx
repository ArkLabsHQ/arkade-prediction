import { useId, useRef, useState } from "react";
import type { BoxJson, MarketJson } from "../shared/api.js";
import { enc } from "./api.js";
import type { Session } from "./chain.js";
import { useApp } from "./ctx.js";
import { n, sats } from "./format.js";
import { verifyPayouts } from "./payoutHistory.js";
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

export function PayoutReceipts({ box, session, market }: { box: BoxJson; session: Session; market: MarketJson }) {
    const { chain, config } = useApp();
    const marketLink = useId();
    const status = useId();
    const inProgress = useRef(false);
    const [checking, setChecking] = useState(false);
    const [result, setResult] = useState<Result>();
    const [failed, setFailed] = useState(false);

    const verify = async () => {
        if (!chain || inProgress.current) return;
        inProgress.current = true;
        setChecking(true);
        setFailed(false);
        try {
            setResult(await verifyPayouts(chain, config, session, market, box));
        } catch {
            setFailed(true);
        } finally {
            inProgress.current = false;
            setChecking(false);
        }
    };

    const receipts = result?.receipts ?? [];
    const incomplete = result?.incomplete ?? 0;
    const verified = receipts.length > 0 && !checking && !failed;
    const retry = failed || (result !== undefined && (receipts.length === 0 || incomplete > 0));
    const action = checking ? "Verifying…" : retry ? "Retry verification" : result ? "Verify again" : "Verify payouts";

    return (
        <div className="payout-receipts">
            <div className="payout-receipts-head">
                <div>
                    <div className="payout-market-name" id={marketLink}>
                        <Link to={"/markets/" + enc(market.id)}>{market.question}</Link>
                    </div>
                    <p className="payout-receipts-status" data-verified={verified} id={status} role="status">
                        {receiptStatus(result, checking, failed, !!chain)}
                    </p>
                </div>
                <button className="btn small" type="button" aria-disabled={checking || !chain} aria-describedby={marketLink + " " + status}
                    onClick={() => void verify()}>
                    {action}
                </button>
            </div>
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
