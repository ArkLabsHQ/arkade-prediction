import { hex } from "@scure/base";
import { useId, useState } from "react";
import { offerContract } from "../core/offers.js";
import { orderReturn } from "../core/orderReturn.js";
import { offerTermsFromJson, type MarketJson, type OfferJson } from "../shared/api.js";
import { enc } from "./api.js";
import type { Session } from "./chain.js";
import { useApp } from "./ctx.js";
import { n, sats } from "./format.js";
import { Link, Panel, Time, Txid, useAction } from "./ui.js";
import { verifiedTerms } from "./verify.js";

export function ReturnedOrders({ offers, markets, session }: {
    offers: OfferJson[]; markets: Map<string, MarketJson> | null; session: Session;
}) {
    const returned = offers.filter(o => (o.status === "settled" || o.status === "cancelled") && o.terms.makerScript === session.script);
    if (!returned.length) return null;
    return (
        <Panel title="Returned orders" className="account-returns">
            <p className="muted small">Check what came back to this wallet after an order expired or was cancelled. A partial fill can change the amount returned.</p>
            <div className="table-wrap">
                <table className="data stacked">
                    <thead><tr><th scope="col">Market</th><th scope="col">Order</th><th scope="col">Status</th><th scope="col">Wallet return</th></tr></thead>
                    <tbody>
                        {returned.map(offer => (
                            <ReturnedOrder key={offer.id} offer={offer} market={markets?.get(offer.marketId)} session={session} />
                        ))}
                    </tbody>
                </table>
            </div>
        </Panel>
    );
}

function ReturnedOrder({ offer, market, session }: { offer: OfferJson; market?: MarketJson; session: Session }) {
    const { chain, config } = useApp();
    const [receipt, setReceipt] = useState<Awaited<ReturnType<typeof orderReturn>>>();
    const act = useAction();
    const questionId = useId();
    const choice = market?.outcomes[offer.outcome === "yes" ? 0 : 1] ?? offer.outcome;
    const verify = () => act.run(async () => {
        if (!chain || !market) return null;
        const terms = offerTermsFromJson(offer.terms);
        const [txid, vout] = offer.id.split(":");
        if (!txid || !/^[0-9a-f]{64}:[0-9]+$/.test(offer.id) || !Number.isSafeInteger(Number(vout)) ||
            offer.terms.maker !== session.pubkey || offer.terms.makerScript !== session.script ||
            hex.encode(offerContract(chain.ark, terms).pkScript) !== offer.script ||
            (await verifiedTerms(chain, config, market)).assets[offer.outcome] !== terms.assetId) {
            throw new Error("The order does not match this wallet and market.");
        }
        const result = await orderReturn(chain, terms, { txid, vout: Number(vout) });
        if (!result) throw new Error("The return could not be verified.");
        setReceipt(result);
        return null;
    });
    return (
        <tr>
            <td id={questionId} data-label="Market"><Link to={"/markets/" + enc(offer.marketId)}>{market?.question ?? offer.marketId}</Link></td>
            <td data-label="Order">{offer.terms.side === "buy" ? "Bet on" : "Cash out"} {choice}<br /><span className="muted small">{sats(offer.terms.priceSats)} per share</span></td>
            <td data-label="Status">{offer.status === "settled" ? "Expired" : "Cancelled"}<br /><span className="muted small"><Time t={offer.updatedAt} /></span></td>
            <td data-label="Wallet return">
                {receipt ? (
                    <div className="order-credit" role="status">
                        <span>Return verified</span>
                        <strong>{sats(receipt.value)}{receipt.shares > 0n && <> + {n(receipt.shares)} {choice}</>}</strong>
                        <Txid txid={receipt.txid} />
                    </div>
                ) : (
                    <>
                        <button className="btn small" type="button" aria-describedby={questionId} disabled={!chain || !market || act.busy} onClick={() => void verify()}>
                            {act.busy ? "Checking…" : act.error ? "Retry verification" : "Verify return"}
                        </button>
                        {act.error && <p className="error-text small" role="alert">Could not verify this return. Try again.</p>}
                        {(!chain || !market) && <p className="muted small">Waiting for wallet and market data.</p>}
                    </>
                )}
            </td>
        </tr>
    );
}
