import { useRef } from "react";
import type { CertificateJson, MarketJson, OfferJson, OraclePolicy, Outcome, SourceJson, TradeJson } from "../../shared/api.js";
import { api, enc, useLive } from "../api.js";
import { useApp } from "../ctx.js";
import { loadRound, PRICE, ticketKey } from "../demoRound.js";
import { SaveMarket, useSavedMarkets } from "../SavedMarkets.js";
import { Racer } from "../SprintTrack.js";
import { fillable } from "../fills.js";
import { MarketPayout, MarketTimeline } from "../MarketTimeline.js";
import { canTradeMarket } from "../marketStatus.js";
import { fromUnix, isReplay, n, pct, providerName, refPct, safeHref, sats, sectionFor, unavailableReason, when } from "../format.js";
import { ErrorBox, Link, Loading, Panel, Time, Txid, navigate, outcomeName, useAsync, useNow, useReviewTarget, useSearch } from "../ui.js";
import { ProofPanel, isProofTracked } from "./Proofs.js";
import { TradePanels, type TradeChoice } from "./Trade.js";

const POLICY: Record<OraclePolicy, string> = {
    "platform-attestor": "Platform attestor: signs only after verifying the source's final on-chain resolution",
    "external-key": "External key: whoever holds this key decides the outcome",
    "dev-oracle": "Development oracle: operator-controlled key, test networks only",
    redstone: "RedStone's signed prices: the vault verifies the signatures itself, with no attestor in between",
};

export function MarketPage({ id }: { id: string }) {
    const { config, session } = useApp();
    const bookmarks = useSavedMarkets(config);
    const tradePanel = useRef<HTMLElement>(null);
    const search = useSearch();
    const params = new URLSearchParams(search);
    const choice: TradeChoice = { outcome: params.get("o") === "no" ? "no" : "yes", side: params.get("trade") === "sell" ? "sell" : "buy" };
    const focusTicket = () => {
        tradePanel.current?.focus({ preventScroll: true });
        tradePanel.current?.scrollIntoView({ block: "start" });
    };
    const choose = (next: TradeChoice, focus = false) => {
        const updated = new URLSearchParams(search);
        updated.set("o", next.outcome);
        if (next.side === "sell") updated.set("trade", "sell");
        else updated.delete("trade");
        navigate(`/markets/${enc(id)}?${updated}`, false);
        if (focus) focusTicket();
    };
    const market = useAsync(() => api<MarketJson>(`/api/markets/${enc(id)}`), [id]);
    const offers = useAsync(() => api<{ offers: OfferJson[] }>(`/api/markets/${enc(id)}/offers?status=open`).then((r) => r.offers), [id]);
    const trades = useAsync(() => api<{ trades: TradeJson[] }>(`/api/markets/${enc(id)}/trades?limit=50`).then((r) => r.trades), [id]);
    const reload = () => {
        market.reload();
        offers.reload();
        trades.reload();
    };
    useLive((c) => {
        if (c === "all" || c.has(id)) reload();
    });
    const now = useNow(1_000);
    if (!market.data) return market.error ? <ErrorBox error={market.error} onRetry={market.reload} /> : <Loading what="market" />;
    const m = market.data;
    const unit = m.terms?.unitSats ?? config.unitSats;
    const trading = !market.error && canTradeMarket(m, now);
    const reason = unavailableReason(m);
    const section = sectionFor(m);
    const crumb = m.source?.event?.title ?? m.category;
    const saved = config.network === "regtest" && config.demoOracleKey && !config.admin ? loadRound(ticketKey(config)) : null;
    const ticket = saved?.id === m.id && saved.vaultTxid === m.vaultTxid ? saved : null;
    return (
        <div className="stack market-detail">
            <header className="mhead">
                <div className="crumbs">
                    <Link to="/markets">Markets</Link> / <Link to={`/markets?s=${encodeURIComponent(section)}`}>{section}</Link>
                    {crumb && crumb.toLowerCase() !== section.toLowerCase() && <> / {crumb}</>}
                </div>
                <div className="title-row">
                    {safeHref(m.source?.image)?.startsWith("https://") && <img className="thumb big" src={m.source!.image!} alt="" referrerPolicy="no-referrer" />}
                    <h1>{m.question}</h1>
                </div>
                <div className="meta-row">
                    <span className={`src p-${m.source?.provider ?? "custom"}`}>{providerName(m) ? `${providerName(m)} mirror` : "Custom market"}</span>
                    {m.oracle.policy === "dev-oracle" && <span className="badge dev">dev oracle</span>}
                    {isReplay(m) && <span className="badge dev">historical replay</span>}
                    <SaveMarket market={m} saved={bookmarks} />
                    {trading && <button className="btn small market-jump" type="button" onClick={focusTicket}>Open trade ticket</button>}
                </div>
                {bookmarks.error && <p className="notice warn" role="alert">{bookmarks.error}</p>}
                {reason && <p className="notice danger">{reason}</p>}
                {!!market.error && (
                    <div className="notice warn" role="status">
                        Showing the last known market status. Trading is unavailable while updates are down.{" "}
                        <button type="button" className="btn small" onClick={market.reload}>Retry</button>
                    </div>
                )}
                {isReplay(m) && <p className="notice">Historical replay: this mirrors a Polymarket market that has already resolved, to exercise settlement on a test network. Its outcome is public.</p>}
                {m.oracle.policy === "dev-oracle" && <p className="notice">This market is resolved by a development oracle the operator controls. It exists for testing only.</p>}
            </header>
            <div className="mcols">
                <div className="stack mtop">
                    <MarketTimeline market={m} now={now} demoTicket={!!ticket} />
                    {m.vault.phase === "resolved" ? <MarketPayout market={m} /> : m.terms && <Quotes m={m} unit={unit} trading={trading && !offers.error} choice={choice} onChoice={(next) => choose(next, true)} />}
                </div>
                <div className="stack mrest">
                    {trading && (
                        <details className="market-data">
                            <summary>Order book</summary>
                            <div>
                                {!!offers.error ? <ErrorBox error={offers.error} onRetry={offers.reload} />
                                    : offers.data ? <Books m={m} offers={offers.data} unit={unit} mine={session?.script} now={now} />
                                    : <Loading what="prices" />}
                            </div>
                        </details>
                    )}
                    <details className="market-data">
                        <summary>Recent trades {trades.data?.length ? <span>{n(trades.data.length)}</span> : null}</summary>
                        <div>
                            {!!trades.error ? <ErrorBox error={trades.error} onRetry={trades.reload} />
                                : trades.data ? <Trades m={m} trades={trades.data} unit={unit} now={now} />
                                : <Loading what="trades" />}
                        </div>
                    </details>
                    {isProofTracked(m) && <ProofPanel m={m} />}
                    <Panel title="Market rules" className="trade-surface">
                        <p className="prose">{m.rules || "No rules text was provided."}</p>
                    </Panel>
                    <details className="market-data">
                        <summary>Settlement and verification</summary>
                        <div className="stack">
                            <Oracle m={m} />
                            <Vault m={m} />
                            {m.source && <Source s={m.source} provider={providerName(m) ?? m.source.provider} />}
                        </div>
                    </details>
                </div>
                <aside ref={tradePanel} tabIndex={-1} className="stack mside" aria-label="Trading">
                    {ticket && <Panel title="Your demo ticket" className="trade-surface">
                        <div className="stack">
                            <svg viewBox="0 0 170 57" width="124" aria-hidden="true"><Racer team={ticket.pick}/></svg>
                            <strong>{outcomeName(m, ticket.pick)} · 1 share for {sats(PRICE)}</strong>
                            <div className="muted small">Trade <Txid txid={ticket.tradeTxid!} /></div>
                            <p>This share belongs to your temporary demo wallet. Its payout is automatic.</p>
                            <Link to="/demo" className="btn wide">{m.vault.phase === "resolved" ? "View my receipt" : "Return to race"}</Link>
                        </div>
                    </Panel>}
                    {(!ticket || session) && <TradePanels m={m} offers={offers.data} offersError={offers.error} retryOffers={offers.reload}
                        trading={trading} now={now} choice={choice} onChoice={choose} onChanged={reload} />}
                </aside>
            </div>
        </div>
    );
}

function Quotes({ m, unit, trading, choice, onChoice }: {
    m: MarketJson;
    unit: string;
    trading: boolean;
    choice: TradeChoice;
    onChoice(choice: TradeChoice): void;
}) {
    const winningSats = BigInt(unit);
    const hasPrices = Object.values(m.book).some(({ ask, bid }) => ask !== null || bid !== null);
    const action = (outcome: Outcome, side: TradeChoice["side"], price: string) => {
        const verb = side === "buy" ? "Bet" : "Cash out";
        const selected = choice.outcome === outcome && choice.side === side;
        return (
            <button type="button" className="market-quote-button" data-current={selected}
                aria-label={`${verb === "Bet" ? "Bet on" : verb} ${m.outcomes[outcome === "yes" ? 0 : 1]} at ${sats(price)} per share`}
                onClick={() => onChoice({ outcome, side })}>
                <span>{verb}</span><strong>{sats(price)}</strong>
            </button>
        );
    };
    return (
        <section className="market-quotes" aria-label={trading ? "Live prices" : "Market prices"}>
            <header><h2>{trading ? "Live prices" : "Market prices"}</h2><span>Per share</span></header>
            <div className="market-quote-grid">
                {(["yes", "no"] as const).map((outcome, i) => {
                    const { ask, bid } = m.book[outcome];
                    const prices = [bid, ask].filter((value): value is string => value !== null);
                    const scaled = prices.length && winningSats > 0n
                        ? Number(prices.reduce((sum, value) => sum + BigInt(value), 0n) * 1000n / (BigInt(prices.length) * winningSats)) / 10
                        : null;
                    const reference = m.source?.referencePrices?.find((r) => r.outcome === m.outcomes[i]);
                    const sourcePercent = reference ? Number(reference.price) * 100 : NaN;
                    const showReference = scaled === null && Number.isFinite(sourcePercent) && sourcePercent >= 0 && sourcePercent <= 100;
                    const implied = scaled ?? (showReference ? sourcePercent : null);
                    const otherAsk = m.book[outcome === "yes" ? "no" : "yes"].ask;
                    return (
                        <div key={outcome} className={`market-quote-card trade-${outcome}`}>
                            <div className="market-quote-name">
                                <strong>{m.outcomes[i]}</strong>
                                <span>{implied === null ? "—" : `${n(Math.round(implied))}%`}</span>
                            </div>
                            {implied !== null && <div className="market-quote-meter" aria-hidden="true">
                                <span style={{ width: `${Math.min(implied, 100)}%` }} />
                            </div>}
                            {showReference && <small>{providerName(m) ?? "Source"} odds</small>}
                            <div className="market-quote-services">
                                {trading && ask ? action(outcome, "buy", ask) : <div><span>Bet</span><strong>{ask ? sats(ask) : "—"}</strong></div>}
                                {trading && bid ? action(outcome, "sell", bid) : <div><span>Cash out</span><strong>{bid ? sats(bid) : "—"}</strong></div>}
                            </div>
                            {trading && !ask && <small>{otherAsk ? "Sold out for now" : "No shares listed"}</small>}
                        </div>
                    );
                })}
            </div>
            <p>{!trading ? "Reference only. Trading is unavailable right now."
                : `${hasPrices ? "Prices imply odds for each outcome." : "No prices listed."} A winning share pays ${sats(unit)}.`}</p>
        </section>
    );
}

const priceOf = (o: OfferJson) => BigInt(o.terms.priceSats);
const byPriceDesc = (a: OfferJson, b: OfferJson) => (priceOf(a) === priceOf(b) ? 0 : priceOf(a) < priceOf(b) ? 1 : -1);

function Books(props: { m: MarketJson; offers: OfferJson[]; unit: string; mine?: string; now: number }) {
    const nowUnix = Math.floor(props.now / 1000);
    return (
        <div className="books">
            {(["yes", "no"] as const).map((o, i) => {
                const live = props.offers.filter((x) => x.outcome === o && fillable(x, nowUnix));
                // Asks descend so the best ask sits just above the spread line, bids descend below it.
                const asks = live.filter((x) => x.terms.side === "sell").sort(byPriceDesc);
                const bids = live.filter((x) => x.terms.side === "buy").sort(byPriceDesc);
                const bestAsk = asks.at(-1);
                const spread = bestAsk && bids[0] ? priceOf(bestAsk) - priceOf(bids[0]) : null;
                return (
                    <div key={o} className="book">
                        <h3>{props.m.outcomes[i]}</h3>
                        {live.length === 0 ? <p className="state">No prices yet</p> : (
                            <div className="table-wrap">
                                <table className="data compact">
                                    <thead>
                                        <tr><th scope="col">You can</th><th scope="col" className="num">Price</th><th scope="col" className="num">Shares</th><th scope="col" className="num">Min fill</th><th scope="col">Expires</th></tr>
                                    </thead>
                                    <tbody>
                                        {asks.map((x) => <BookRow key={x.id} o={x} unit={props.unit} mine={props.mine} now={props.now} />)}
                                        <tr className="spread"><td colSpan={5}>{spread === null ? "Prices on one side only" : `Gap ${n(spread)} sats`}</td></tr>
                                        {bids.map((x) => <BookRow key={x.id} o={x} unit={props.unit} mine={props.mine} now={props.now} />)}
                                    </tbody>
                                </table>
                            </div>
                        )}
                    </div>
                );
            })}
        </div>
    );
}

function BookRow({ o, unit, mine, now }: { o: OfferJson; unit: string; mine?: string; now: number }) {
    const ask = o.terms.side === "sell";
    return (
        <tr className={ask ? "ask-row" : "bid-row"}>
            <td>{ask ? "Bet" : "Cash out"}{o.terms.makerScript === mine && <span className="badge mine">yours</span>}</td>
            <td className="num"><span className={ask ? "ask" : "bid"}>{n(o.terms.priceSats)}</span> <span className="muted">{pct(o.terms.priceSats, unit)}</span></td>
            <td className="num">{n(o.remaining)}</td>
            <td className="num">{n(o.terms.minFill)}</td>
            <td>{o.terms.expiresAtUnix === "0" ? "never" : <Time t={fromUnix(o.terms.expiresAtUnix)} now={now} />}</td>
        </tr>
    );
}

function Trades({ m, trades, unit, now }: { m: MarketJson; trades: TradeJson[]; unit: string; now: number }) {
    if (trades.length === 0) return <p className="state">No trades yet.</p>;
    return (
        <div className="table-wrap">
            <table className="data compact">
                <thead>
                    <tr><th scope="col">Time</th><th scope="col">Outcome</th><th scope="col">Type</th><th scope="col" className="num">Shares</th><th scope="col" className="num">Price</th><th scope="col">Tx</th></tr>
                </thead>
                <tbody>
                    {trades.map((t, i) => (
                        <tr key={`${t.txid}:${t.offerId ?? ""}:${i}`}>
                            <td><Time t={t.at} now={now} /></td>
                            <td>{m.outcomes[t.outcome === "yes" ? 0 : 1]}</td>
                            <td>{t.kind === "mint-match" || t.makerSide === "sell" ? "bought" : "sold"}</td>
                            <td className="num">{n(t.qty)}</td>
                            <td className="num">{n(t.priceSats)} <span className="muted">{pct(t.priceSats, unit)}</span></td>
                            <td><Txid txid={t.txid} /></td>
                        </tr>
                    ))}
                </tbody>
            </table>
        </div>
    );
}

function Oracle({ m }: { m: MarketJson }) {
    const review = useReviewTarget("settlement");
    return (
        <Panel focusRef={review} title="Who decides the result">
            <dl className="kv">
                <dt>Policy</dt><dd>{POLICY[m.oracle.policy]}{m.oracle.label ? ` (${m.oracle.label})` : ""}</dd>
                <dt>Keys</dt><dd className="mono break">{m.oracle.keys.join("\n") || "—"}</dd>
                <dt>Threshold</dt><dd>{m.oracle.threshold} of {m.oracle.keys.length}, epoch {m.oracle.epoch}</dd>
                <dt>Status</dt><dd>{m.resolution.status}</dd>
                {m.resolution.detail && <><dt>Detail</dt><dd className="prose">{m.resolution.detail}</dd></>}
            </dl>
            {m.resolution.certificate && <Certificate m={m} c={m.resolution.certificate} />}
        </Panel>
    );
}

function Certificate({ m, c }: { m: MarketJson; c: CertificateJson }) {
    return (
        <>
            <h3>Certificate</h3>
            <dl className="kv">
                <dt>Outcome</dt><dd>{outcomeName(m, c.outcome)} (vector {c.numerators.join(", ")} / {c.denominator})</dd>
                <dt>Issued</dt><dd>{when(c.issuedAt)}</dd>
                <dt>Signer</dt><dd className="mono break">{c.signer}</dd>
                <dt>Evidence digest</dt><dd className="mono break">{c.evidenceDigest}</dd>
                <dt>Signature</dt><dd className="mono break">{c.signature}</dd>
                {c.sourceBlock && <><dt>Source block</dt><dd className="mono break">{c.sourceBlock.number} {c.sourceBlock.hash}</dd></>}
            </dl>
        </>
    );
}

function Vault({ m }: { m: MarketJson }) {
    const t = m.terms;
    return (
        <Panel title="Vault and terms">
            <dl className="kv">
                <dt>Phase</dt><dd>{m.vault.phase}{m.vault.outcome ? `: ${outcomeName(m, m.vault.outcome)}` : ""}</dd>
                <dt>Collateral</dt><dd>{m.vault.valueSats ? sats(m.vault.valueSats) : "—"}</dd>
                <dt>Vault coin</dt><dd className="mono break">{m.vault.outpoint ?? "—"}</dd>
                <dt>Coin expiry</dt><dd>{m.vault.expiresAt ? when(m.vault.expiresAt) : "—"}</dd>
                <dt>Open interest</dt><dd>{n(m.stats.openInterestSets)} pairs, volume {sats(m.stats.volumeSats)} in {m.stats.trades} trades</dd>
                {t && (
                    <>
                        <dt>Unit</dt><dd>{sats(t.unitSats)} per pair (1 {m.outcomes[0]} + 1 {m.outcomes[1]})</dd>
                        <dt>Cap</dt><dd>{sats(t.capSats)} in the vault</dd>
                        <dt>Timeout</dt><dd>{t.timeoutAtUnix === "0" ? "None" : `${when(fromUnix(t.timeoutAtUnix))}: if still unresolved, every share pays half`}</dd>
                        <dt>Exit delay</dt><dd>{t.exitDelaySeconds} s</dd>
                        <dt>Binding</dt><dd className="mono break">{t.binding}</dd>
                        <dt>Asset ids</dt>
                        <dd className="mono break">{`CTRL ${t.assets.ctrl}\n${m.outcomes[0]} ${t.assets.yes}\n${m.outcomes[1]} ${t.assets.no}`}</dd>
                    </>
                )}
            </dl>
        </Panel>
    );
}

function Source({ s, provider }: { s: SourceJson; provider: string }) {
    const href = safeHref(s.url);
    return (
        <Panel title="Source market">
            <dl className="kv">
                <dt>Provider</dt><dd>{provider} {href ? <a href={href} target="_blank" rel="noopener noreferrer">{s.slug}</a> : s.slug}</dd>
                <dt>Source status</dt><dd>{s.sourceStatus ?? "—"}</dd>
                <dt>Resolution source</dt><dd className="prose">{s.resolutionSource || "—"}</dd>
                <dt>Protocol</dt><dd>{s.protocol}</dd>
                <dt>Condition id</dt><dd className="mono break">{s.conditionId}</dd>
                <dt>Question id</dt><dd className="mono break">{s.questionId}</dd>
                <dt>Resolver</dt><dd className="mono break">{s.resolver ?? "—"}</dd>
            </dl>
            {s.referencePrices && s.referencePrices.length > 0 && (
                <>
                    <h3>{provider} odds (for reference only)</h3>
                    <table className="data compact">
                        <thead><tr><th scope="col">Outcome</th><th scope="col" className="num">Reference</th><th scope="col">As of</th></tr></thead>
                        <tbody>{s.referencePrices.map((r) => <tr key={r.outcome}><td>{r.outcome}</td><td className="num">{refPct(r.price)}</td><td>{when(r.asOf)}</td></tr>)}</tbody>
                    </table>
                </>
            )}
            {s.clarifications.length > 0 && (
                <>
                    <h3>Clarifications</h3>
                    <ul className="plain">{s.clarifications.map((c, i) => <li key={i}><span className="muted">{when(c.observedAt)}</span> <span className="prose">{c.note}</span></li>)}</ul>
                </>
            )}
        </Panel>
    );
}
