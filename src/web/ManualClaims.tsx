import type { MarketJson } from "../shared/api.js";
import { enc } from "./api.js";
import type { Session } from "./chain.js";
import { useApp } from "./ctx.js";
import { n, sats } from "./format.js";
import { checkManualClaim, confirmedClaims, missingClaimDetails } from "./claimRecovery.js";
import type { LogEntry } from "./txlog.js";
import { Link, Panel, Time, Txid, useAction } from "./ui.js";
import "./payout-receipts.css";

export function ManualClaims({ session, log, index }: { session: Session; log: LogEntry[]; index: Map<string, MarketJson> | null }) {
    const claims = confirmedClaims(log);
    if (!claims.length) return null;
    const complete = claims.filter(e => !missingClaimDetails(e));
    const paid = complete.reduce((sum, e) => sum + BigInt(e.sats!), 0n);
    return (
        <Panel title="Manual claims">
            {complete.length > 0 && <p className="account-paid">
                <strong>{sats(paid)}</strong>
                <span className="muted small">{complete.length === claims.length ? "confirmed in this browser" : "from receipts with known amounts"}</span>
            </p>}
            <ul className="payout-receipts-list" aria-label="Manual claim receipts">
                {claims.map(e => <Receipt key={e.id} entry={e} session={session} market={e.marketId ? index?.get(e.marketId) : undefined} />)}
            </ul>
        </Panel>
    );
}

function Receipt({ entry, session, market }: { entry: LogEntry; session: Session; market?: MarketJson }) {
    const { chain, config } = useApp();
    const act = useAction();
    const check = () => act.run(async () => {
        if (!chain || !await checkManualClaim(chain, config, session.script, entry)) {
            throw new Error("The indexer could not confirm this receipt. Check again later.");
        }
        return null;
    });
    const proof = entry.redemption;
    const verified = !!proof && !act.busy && !act.error;
    const shares = proof && market ? [
        proof.yes !== "0" && n(proof.yes) + " " + market.outcomes[0],
        proof.no !== "0" && n(proof.no) + " " + market.outcomes[1],
    ].filter(Boolean).join(" · ") : entry.qty ? n(entry.qty) : "Unknown";
    const missing = missingClaimDetails(entry);
    return (
        <li className="payout-receipt manual-receipt">
            <div className="payout-receipts-head">
                <div>
                    <div className="payout-market-name">
                        {market ? <Link to={"/markets/" + enc(market.id) + "?review=payout"}>{market.question}</Link> : entry.marketId ?? entry.label}
                    </div>
                    <p className="payout-receipts-status" role="status" data-verified={verified}>
                        {act.busy ? "Checking claim…" : act.error ? "Could not verify claim" : verified ? "Claim verified"
                            : missing ? "Waiting for claim details" : "Saved in this browser"}
                        {" · "}<Time t={entry.at} />
                    </p>
                </div>
                {entry.txid && <button className="btn small" type="button" disabled={act.busy || !chain} onClick={() => void check()}>
                    {act.error ? "Retry verification" : proof ? "Verify again" : "Verify claim"}
                </button>}
            </div>
            <dl className="payout-receipt-values">
                <div className="payout-receipt-total"><dt>Winnings</dt><dd>{entry.sats ? <strong>{sats(entry.sats)}</strong> : "Unknown"}</dd></div>
                <div><dt>Shares redeemed</dt><dd>{shares}</dd></div>
                {entry.txid && <div><dt>Transaction</dt><dd><Txid txid={entry.txid} /></dd></div>}
            </dl>
            {act.error && <p className="payout-receipts-unavailable" role="alert">
                {missing ? "The receipt is incomplete." : "Showing the last saved receipt."} Check again when the indexer is available.
            </p>}
        </li>
    );
}
