import { useRef, useState, type ReactNode, type Ref } from "react";
import { CARRIER_SATS, mergeSets, mintSets, redeemAll } from "../../core/actions.js";
import { MIN_BET_SATS, minFillFor, offerTooSmall, type Side } from "../../core/offers.js";
import { BINARY_VECTORS, redemptionPayout, type BinaryOutcome } from "../../core/payout.js";
import type { BoxJson, CertificateJson, MarketJson, OfferJson, Outcome } from "../../shared/api.js";
import { api, enc, refreshOffers } from "../api.js";
import {
    canEnablePayout, cancelFresh, ensureBox, fillWithRetry, logged, oracleKeyFor, postOrder, resolveAsOracle, sendCertificate, type Chain, type Session,
} from "../chain.js";
import { useApp } from "../ctx.js";
import { fillable, planFill, type Plan } from "../fills.js";
import { WalletGate } from "../Flow.js";
import { count, fromUnix, n, pct, sats, short, when } from "../format.js";
import { canTradeMarket } from "../marketStatus.js";
import { PayoutSetup } from "../PayoutSetup.js";
import { ORDER_EXPIRIES, orderExpiry } from "../orderExpiry.js";
import { ActionStatus, ErrorBox, Link, Loading, Panel, Time, Txid, outcomeName, useAction, useAsync } from "../ui.js";
import { verifiedTerms } from "../verify.js";
import "../trading.css";

const VERIFYING = "Verifying the market against the Arkade indexer";

async function requireTrading(m: MarketJson): Promise<void> {
    if (!canTradeMarket(m, Date.now())) throw new Error("Trading is unavailable on this market.");
    const latest = await api<MarketJson>(`/api/markets/${enc(m.id)}`);
    if (!canTradeMarket(latest, Date.now())) throw new Error("Trading is unavailable on this market.");
}

interface Live {
    m: MarketJson;
    chain: Chain;
    session: Session;
    onChanged(): void;
}

export interface TradeChoice {
    outcome: Outcome;
    side: Side;
}

interface TradeProps {
    m: MarketJson;
    offers?: OfferJson[];
    offersError?: unknown;
    retryOffers(): void;
    trading: boolean;
    now: number;
    choice: TradeChoice;
    onChoice(choice: TradeChoice): void;
    onChanged(): void;
}

export function TradePanels({ m, offers, offersError, retryOffers, trading, now, choice, onChoice, onChanged }: TradeProps) {
    const { chain, session } = useApp();
    const [orderSeed, setOrderSeed] = useState<TradeChoice | null>(null);
    const orderPanel = useRef<HTMLDetailsElement>(null);
    if (!m.terms) return null;
    if (!chain || !session) return (
        <Panel title={trading ? "Place a bet" : "Your bets"} className="trade-surface trade-locked">
            <WalletGate action={trading ? choice.side === "buy" ? "place a bet" : "cash out" : "view your bets and orders"} />
        </Panel>
    );
    const unsettled = m.vault.phase === "open" && !["activating", "failed", "hidden", "resolved"].includes(m.status);
    const live: Live = { m, chain, session, onChanged };
    const customPrice = () => {
        setOrderSeed(choice);
        requestAnimationFrame(() => {
            if (!orderPanel.current) return;
            orderPanel.current.open = true;
            orderPanel.current.querySelector("summary")?.focus({ preventScroll: true });
            orderPanel.current.scrollIntoView({ block: "nearest" });
        });
    };
    return (
        <>
            <Ticket {...live} offers={offers} offersError={offersError} retryOffers={retryOffers}
                choice={choice} onChoice={onChoice} onCustomPrice={customPrice} trading={trading} now={now} />
            <Position {...live} />
            <MyOrders {...live} offers={offers} trading={trading} now={now} />
            {trading && <OrderForm key={orderSeed ? `${orderSeed.side}:${orderSeed.outcome}` : "order"} {...live}
                initialChoice={orderSeed ?? choice} disclosureRef={orderPanel} />}
            {unsettled && <Sets {...live} trading={trading} />}
            {unsettled && oracleKeyFor(session, m) && <Resolve {...live} now={now} />}
        </>
    );
}

function TradeDisclosure({ id, title, children, elementRef }: {
    id?: string;
    title: ReactNode;
    children: ReactNode;
    elementRef?: Ref<HTMLDetailsElement>;
}) {
    return (
        <details ref={elementRef} id={id} className="trade-disclosure">
            <summary>{title}</summary>
            <div className="trade-disclosure-body">{children}</div>
        </details>
    );
}

function Seg<T extends string>(props: { name: string; value: T; options: readonly (readonly [T, ReactNode])[]; onChange(v: T): void }) {
    return (
        <div className="seg" role="radiogroup" aria-label={props.name}>
            {props.options.map(([v, label]) => (
                <label key={v} className={`o-${v}${v === props.value ? " on" : ""}`}>
                    <input type="radio" name={props.name} value={v} checked={v === props.value} onChange={() => props.onChange(v)} />
                    {label}
                </label>
            ))}
        </div>
    );
}

const outcomeOptions = (m: MarketJson) => [["yes", m.outcomes[0]], ["no", m.outcomes[1]]] as const;
const assetOf = (m: MarketJson, o: Outcome) => (o === "yes" ? m.terms!.assets.yes : m.terms!.assets.no);

function Ticket({ m, chain, session, onChanged, offers, offersError, retryOffers, choice, onChoice, onCustomPrice, trading, now }: Live &
    Pick<TradeProps, "offers" | "offersError" | "retryOffers" | "choice" | "onChoice" | "trading" | "now"> & { onCustomPrice(): void }) {
    const { config, holdings, holdingsError, refreshHoldings } = useApp();
    const unit = BigInt(m.terms!.unitSats);
    const { outcome, side } = choice;
    const [qtyText, setQtyText] = useState("1");
    const [limit, setLimit] = useState<{ selection: string; value: string } | null>(null);
    const [autoClaim, setAutoClaim] = useState(config.autoClaim === true && m.terms?.vaultVersion === 3);
    const act = useAction();
    if (!trading) return act.busy || act.error || act.done ? (
        <Panel title="Trade receipt" className="trade-surface">
            <ActionStatus s={act} />
            {act.error && <Link to="/portfolio">Review pending transactions</Link>}
        </Panel>
    ) : null;
    const selection = `${side}:${outcome}:${qtyText}`;
    const boundText = limit?.selection === selection ? limit.value : null;
    const label = m.outcomes[outcome === "yes" ? 0 : 1];
    const qty = count(qtyText);
    const asset = assetOf(m, outcome);
    const book = (offers ?? []).filter((order) => order.terms.assetId === asset);
    const nowUnix = Math.floor(now / 1000);
    const chosenOfferSide = side === "buy" ? "sell" : "buy";
    const fillableOrders = (offers ?? []).filter((order) => order.terms.side === chosenOfferSide && fillable(order, nowUnix, session.script));
    const resting = fillableOrders.filter((order) => order.terms.assetId === asset);
    const otherAvailable = fillableOrders.some((order) => order.terms.assetId === assetOf(m, outcome === "yes" ? "no" : "yes"));
    const plan = offers && !offersError && qty ? planFill(book, side, qty, nowUnix, session.script) : null;
    const bound = boundText === null ? plan?.notional ?? null : count(boundText);
    const held = holdings?.assets.get(asset) ?? 0n;
    const supportsAutoClaim = config.autoClaim !== false;
    const boxed = side === "buy" && supportsAutoClaim && autoClaim;
    const deposit = boxed ? CARRIER_SATS : 0n;
    const requiredSats = plan ? plan.notional + CARRIER_SATS + deposit : 0n;
    const needsFunds = side === "buy" && holdings && holdings.plainSats < requiredSats;
    const minShares = plan && plan.legs.length === 0 && resting.length > 0 && qty
        ? Array.from({ length: 400 }, (_, i) => qty + BigInt(i + 1)).find((q) => planFill(book, side, q, nowUnix, session.script).qty === q) ?? null
        : null;

    let blocker: string | null = null;
    if (offersError) blocker = "Live prices are unavailable.";
    else if (!offers) blocker = "Loading prices…";
    else if (!qty) blocker = "Enter a whole number greater than zero.";
    else if (side === "sell" && holdings && held === 0n) blocker = `You have no ${label} shares in your wallet to cash out.`;
    else if (!resting.length) blocker = side === "buy"
        ? otherAvailable ? `${label} is sold out for now.` : `No one is offering ${label} right now.`
        : `No one is buying ${label} right now.`;
    else if (!plan || !plan.legs.length) blocker = minShares
        ? `At this price, the smallest trade is ${n(minShares)} shares.`
        : "There are no fills for this share count.";
    else if (plan.qty < qty) blocker = `Only ${n(plan.qty)} of ${n(qty)} shares can trade at current prices.`;
    else if (plan.notional < MIN_BET_SATS) blocker = `The minimum trade is ${sats(MIN_BET_SATS)}.`;
    else if (bound === null || (side === "buy" && bound === 0n)) blocker = `Enter a valid ${side === "buy" ? "maximum price" : "minimum payout"}.`;
    else if (side === "buy" ? plan.notional > bound : plan.notional < bound) blocker = side === "buy" ? "The share cost is above your limit." : "The cash-out amount is below your limit.";
    else if (holdingsError) blocker = "Wallet balance is unavailable.";
    else if (!holdings) blocker = "Checking your wallet balance…";
    else if (needsFunds) blocker = `You have ${sats(holdings.plainSats)} available. This trade needs ${sats(requiredSats)}, including wallet change.`;
    else if (side === "sell" && held < qty) blocker = `You have ${n(held)} ${label} shares available.`;

    const submit = () => act.run(async (step) => {
        step(VERIFYING);
        const terms = await verifiedTerms(chain, config, m);
        let receiveScript: Uint8Array | undefined;
        if (boxed) {
            step("Setting up automatic payout");
            receiveScript = await ensureBox(chain, session, m, terms);
        }
        await requireTrading(m);
        step(side === "buy" ? "Placing your bet" : "Cashing out");
        const r = await logged(chain, session,
            { kind: side, label: `${side === "buy" ? "Bet on" : "Cash out"} ${qty} ${label}${boxed ? " (paid automatically)" : ""}`, marketId: m.id, outcome, qty: String(qty) },
            (ctx) => fillWithRetry(ctx, session.party, book, { side, qty: qty!, bound: bound!, takerScript: session.script, receiveScript, assetId: terms.assets[outcome] }),
            (r) => ({ sats: r.notional.toString(), qty: r.qty.toString() }));
        step("Updating prices");
        await refreshOffers(r.touched);
        onChanged();
        void refreshHoldings();
        setLimit(null);
        return (
            <div className="trade-receipt">
                <strong>{side === "buy" ? "Bet placed:" : "Cashed out"} {n(r.qty)} {label} {r.qty === 1n ? "share" : "shares"} for {sats(r.notional)}.</strong>
                <span>{boxed ? "Payout and deposit return to this wallet after settlement." : side === "buy" ? "Your shares are in this wallet." : "The proceeds are in this wallet."}</span>
                {r.retried && <span>The price moved and the trade stayed within your limit.</span>}
                <details><summary>Transaction receipt</summary><Txid txid={r.txid} /></details>
            </div>
        );
    });

    const noPrice = !!offers && !offersError && resting.length === 0 && (side === "buy" || held > 0n);
    const fullPlan = plan && plan.qty === qty && plan.qty > 0n;
    const submitLabel = fullPlan && qty && !blocker
        ? side === "buy" ? `Bet on ${label}: ${n(qty)} shares for ${sats(plan.notional)}` : `Cash out ${n(qty)} ${label} shares for ${sats(plan.notional)}`
        : side === "buy" ? `Bet on ${label}` : "Cash out";
    const prices = Object.fromEntries(outcomeOptions(m).map(([v]) => {
        const orders = fillableOrders.filter((order) => order.terms.assetId === assetOf(m, v));
        const values = orders.map((o) => BigInt(o.terms.priceSats));
        return [v, values.length ? values.reduce((a, b) => side === "buy" ? (a < b ? a : b) : (a > b ? a : b)) : null];
    }));
    return (
        <Panel title={side === "buy" ? "Place a bet" : "Cash out"} className={`trade-surface trade-ticket trade-${outcome}`}>
            <fieldset className="trade-inputs" disabled={act.busy}>
                <Seg name="Side" value={side} options={[["buy", "Bet"], ["sell", "Cash out"]] as const}
                    onChange={(v) => { setLimit(null); onChoice({ outcome, side: v }); }} />
                <div className="trade-outcomes" role="radiogroup" aria-label="Outcome">
                    {outcomeOptions(m).map(([v, name]) => (
                        <label key={v} className={`trade-outcome trade-${v}`} data-selected={outcome === v}>
                            <input type="radio" name="Outcome" aria-label={name} value={v} checked={outcome === v}
                                onChange={() => { setLimit(null); onChoice({ side, outcome: v }); }} />
                            <span>{name}</span>
                            <small>{!offers || !!offersError ? "—" : prices[v] === null || prices[v] === undefined ? "No offer" : `${sats(prices[v])} / share`}</small>
                        </label>
                    ))}
                </div>
                <div className="trade-quantity">
                    <label className="field">
                        <span>Shares</span>
                        <input inputMode="numeric" autoComplete="off" maxLength={15} value={qtyText}
                            onChange={(e) => { setQtyText(e.target.value); setLimit(null); }} />
                    </label>
                    <div className="trade-stepper">
                        <button type="button" className="btn" aria-label="Fewer shares" disabled={!qty || qty <= 1n}
                            onClick={() => { setQtyText(String(qty! - 1n)); setLimit(null); }}>−</button>
                        <button type="button" className="btn" aria-label="More shares" disabled={qty === 999_999_999_999_999n}
                            onClick={() => { setQtyText(String((qty ?? 0n) + 1n)); setLimit(null); }}>+</button>
                    </div>
                </div>
                {side === "buy" && supportsAutoClaim && (
                    <label className="trade-autopay">
                        <input type="checkbox" checked={autoClaim} aria-label="Get paid automatically"
                            onChange={(e) => setAutoClaim(e.target.checked)} />
                        <span>
                            <strong>Get paid automatically</strong>
                            <small>Your wallet receives the payout while you are offline. The refundable deposit of {sats(CARRIER_SATS)} comes back at settlement even if you lose.</small>
                        </span>
                    </label>
                )}
                {side === "buy" && !boxed && holdings && !holdings.assets.size && (
                    <p className="trade-caption">Your wallet also reserves {sats(CARRIER_SATS)} while it holds shares.
                        {canEnablePayout(m, config) && " You can set up automatic payout later in Portfolio."}</p>
                )}
                {fullPlan ? <Preview plan={plan} side={side} unit={unit} label={label} deposit={deposit} />
                    : side === "buy" && <p className="trade-caption">Each winning share pays {sats(unit)}.</p>}
                {fullPlan && (
                    <TradeDisclosure title="Price protection">
                        <label className="field">
                            <span>{side === "buy" ? "Max spend (sats)" : "Lowest payout you'll take (sats)"}</span>
                            <input inputMode="numeric" autoComplete="off" value={boundText ?? plan.notional.toString()}
                                onChange={(e) => setLimit({ selection, value: e.target.value })} />
                        </label>
                        <small className="muted">{side === "buy" ? "Maximum share cost, before any refundable deposit." : "Minimum amount you will accept for these shares."}</small>
                        {boundText !== null && <button type="button" className="linklike" onClick={() => setLimit(null)}>Reset to quoted price</button>}
                    </TradeDisclosure>
                )}
                {blocker && (
                    <div className="trade-blocker" aria-live="polite">
                        <span>{blocker}</span>
                        {minShares && !plan?.legs.length && <button type="button" className="linklike" onClick={() => { setQtyText(String(minShares)); setLimit(null); }}>Use {n(minShares)} shares</button>}
                        {!!offersError && <button type="button" className="linklike" onClick={retryOffers}>Retry prices</button>}
                        {!!holdingsError && !offersError && <button type="button" className="linklike" onClick={() => void refreshHoldings()}>Refresh balance</button>}
                        {!!needsFunds && !!fullPlan && <Link to={`/wallet?returnTo=${enc(location.pathname + location.search)}`}>Add sats</Link>}
                        {noPrice && <button type="button" className="linklike" aria-controls="custom-price" onClick={onCustomPrice}>Open custom order</button>}
                    </div>
                )}
                <button type="button" className="btn wide trade-action" disabled={!!blocker || act.busy} onClick={() => void submit()}>
                    {act.busy ? "Submitting…" : submitLabel}
                </button>
                {holdings && <p className="trade-caption">
                    {side === "buy" ? `${sats(holdings.plainSats)} available · Keep ${sats(CARRIER_SATS)} for change` : `${n(held)} ${label} shares in wallet`}
                </p>}
            </fieldset>
            <ActionStatus s={act} />
            {act.error && <Link to="/portfolio">Review pending transactions</Link>}
        </Panel>
    );
}

function Preview({ plan, side, unit, label, deposit }: { plan: Plan; side: Side; unit: bigint; label: string; deposit: bigint }) {
    const avg10 = (plan.notional * 10n) / plan.qty;
    return (
        <div className="trade-preview">
            <dl className="trade-totals">
                {side === "buy" && <>
                    <div><dt>Share cost</dt><dd>{sats(plan.notional)}</dd></div>
                    {deposit > 0n && <div><dt>Refundable deposit</dt><dd>{sats(deposit)}</dd></div>}
                    <div><dt>If {label} wins</dt><dd>{sats(plan.qty * unit)}</dd></div>
                </>}
                {side === "sell" && <div><dt>Shares sold</dt><dd>{n(plan.qty)} {label}</dd></div>}
                <div className="trade-total"><dt>{side === "buy" ? "Total today" : "You receive"}</dt><dd>{sats(plan.notional + deposit)}</dd></div>
            </dl>
            <details className="trade-breakdown">
                <summary>Price breakdown · {avg10 / 10n}.{avg10 % 10n} sats per share</summary>
                <div className="table-wrap">
                    <table className="data compact">
                        <thead><tr><th scope="col" className="num">Unit price</th><th scope="col" className="num">Shares</th><th scope="col" className="num">Sats</th></tr></thead>
                        <tbody>{plan.legs.map((l) => (
                            <tr key={l.offer.id}>
                                <td className="num">{n(l.price)}</td><td className="num">{n(l.qty)}</td><td className="num">{n(l.qty * l.price)}</td>
                            </tr>
                        ))}</tbody>
                    </table>
                </div>
            </details>
        </div>
    );
}

export const boxShares = (boxes: BoxJson[], assetId: string) =>
    boxes.flatMap((b) => b.coins).flatMap((c) => c.assets).filter((a) => a.assetId === assetId).reduce((s, a) => s + BigInt(a.amount), 0n);

function Position({ m, chain, session, onChanged }: Live) {
    const { config, holdings, holdingsError, refreshHoldings } = useApp();
    const act = useAction();
    const t = m.terms!;
    const boxes = useAsync(() => api<{ boxes: BoxJson[] }>(`/api/boxes?ownerScript=${session.script}`).then((r) => r.boxes.filter((b) => b.marketId === m.id)), [session.script, m]);
    const boxYes = boxShares(boxes.data ?? [], t.assets.yes);
    const boxNo = boxShares(boxes.data ?? [], t.assets.no);
    const yes = holdings?.assets.get(t.assets.yes) ?? 0n;
    const no = holdings?.assets.get(t.assets.no) ?? 0n;
    const outcome = m.vault.phase === "resolved" ? m.vault.outcome : null;
    const payout = outcome ? redemptionPayout([yes, no], BINARY_VECTORS[outcome], BigInt(t.unitSats)) : 0n;
    const hasShares = yes > 0n || no > 0n;
    const hasBox = boxYes > 0n || boxNo > 0n;
    const claimed = !boxes.error && boxes.data?.some((box) => box.status === "claimed");
    const redeem = (o: BinaryOutcome) => act.run(async (step) => {
        step(VERIFYING);
        const terms = await verifiedTerms(chain, config, m);
        step(payout > 0n ? "Collecting your payout" : "Clearing shares");
        const r = await logged(chain, session, { kind: "redeem", label: `Collect winnings: ${m.question.slice(0, 60)}`, marketId: m.id, outcome: o },
            (ctx) => redeemAll(ctx, session.party, terms, o),
            (r) => ({ sats: r.payout.toString(), qty: String(r.yesBurn + r.noBurn) }));
        void refreshHoldings();
        onChanged();
        return <>Collected {sats(r.payout)} for {n(r.yesBurn + r.noBurn)} shares. <details><summary>Transaction receipt</summary><Txid txid={r.txid} /></details></>;
    });
    return (
        <Panel title="Your bets" className="trade-surface trade-position">
            {holdingsError ? <ErrorBox error={holdingsError} onRetry={() => void refreshHoldings()} /> : !holdings ? <Loading what="wallet balance" /> : hasShares ? (
                <dl className="trade-holdings" aria-label="Shares in your wallet">
                    {outcomeOptions(m).map(([v, label]) => (
                        <div key={v} className={`trade-${v}`}><dt>{label}</dt><dd>{n(v === "yes" ? yes : no)} <span>shares in wallet</span></dd></div>
                    ))}
                </dl>
            ) : !hasBox && !claimed && !boxes.loading && !boxes.error ? <p className="trade-caption">No shares held in this wallet for this market.</p> : null}
            <PayoutSetup market={m} onChange={boxes.reload} />
            {!!boxes.error ? <ErrorBox error={boxes.error} onRetry={boxes.reload} /> : hasBox ? (
                <div className="trade-automatic">
                    <div className="trade-state"><span className="trade-state-dot" aria-hidden="true" /><strong>{outcome ? "Automatic payout pending" : "Automatic payout on"}</strong></div>
                    <p>{[boxYes > 0n ? `${n(boxYes)} ${m.outcomes[0]}` : null, boxNo > 0n ? `${n(boxNo)} ${m.outcomes[1]}` : null].filter(Boolean).join(" and ")} held for settlement.</p>
                    <Link to="/portfolio">{outcome ? "View payout status in Portfolio" : "Manage or withdraw shares in Portfolio"}</Link>
                </div>
            ) : claimed && <div className="trade-automatic"><strong>Automatic payout reported</strong><Link to="/portfolio">Verify payout in Portfolio</Link></div>}
            {outcome && hasShares && (
                <div className="trade-payout">
                    <div><span>Wallet payout</span><strong>{sats(payout)}</strong></div>
                    <p>{outcome === "invalid" ? "Both outcomes pay half the usual payout." : payout > 0n ? `${outcomeName(m, outcome)} was the winning outcome.` : "These shares did not win."}</p>
                    <button type="button" className={`btn wide ${payout > 0n ? "trade-action" : "ghost"}`}
                        disabled={act.busy || !!holdingsError} onClick={() => void redeem(outcome)}>
                        {payout > 0n ? `Collect ${sats(payout)} winnings` : "Clear losing shares (pays 0 sats)"}
                    </button>
                </div>
            )}
            <ActionStatus s={act} />
        </Panel>
    );
}

function Sets({ m, chain, session, onChanged, trading }: Live & { trading: boolean }) {
    const { config, holdings, refreshHoldings } = useApp();
    const t = m.terms!;
    const unit = BigInt(t.unitSats);
    const [text, setText] = useState("1");
    const act = useAction();
    const k = count(text);
    const yes = holdings?.assets.get(t.assets.yes) ?? 0n;
    const no = holdings?.assets.get(t.assets.no) ?? 0n;
    const room = m.vault.valueSats ? (BigInt(t.capSats) - BigInt(m.vault.valueSats)) / unit : null;
    const mintBlock = !trading ? "minting is available while trading is open"
        : !k ? "enter a whole number of pairs"
        : room !== null && k > room ? `this market has room for ${n(room)} more pairs`
        : holdings && holdings.plainSats < k * unit + CARRIER_SATS ? `you need ${sats(k * unit + CARRIER_SATS)} in your balance` : null;
    const mergeBlock = !k ? "enter a whole number of pairs" : yes < k || no < k ? `you need ${n(k)} of each; you have ${n(yes)} ${m.outcomes[0]} and ${n(no)} ${m.outcomes[1]}` : null;
    const run = (kind: "mint" | "merge") => act.run(async (step) => {
        step(VERIFYING);
        const terms = await verifiedTerms(chain, config, m);
        if (kind === "mint") await requireTrading(m);
        step(kind === "mint" ? "Minting pairs" : "Merging pairs");
        const r = await logged(chain, session, { kind, label: `${kind === "mint" ? "Mint" : "Merge"} ${k} pairs`, marketId: m.id, qty: String(k), sats: String(k! * unit) },
            (ctx) => (kind === "mint" ? mintSets : mergeSets)(ctx, session.party, terms, k!));
        void refreshHoldings();
        onChanged();
        return <>{kind === "mint" ? "Minted" : "Merged"} {n(k!)} pairs {kind === "mint" ? "for" : "into"} {sats(k! * unit)}. <Txid txid={r.txid} /></>;
    });
    return (
        <TradeDisclosure title={`Mint or merge ${m.outcomes[0]} + ${m.outcomes[1]} pairs`}>
                <p className="muted small">Mint: lock {sats(unit)} to get one {m.outcomes[0]} and one {m.outcomes[1]} share. Merge: hand one of each back for {sats(unit)}.</p>
                <label className="field">
                    <span>Pairs</span>
                    <input inputMode="numeric" autoComplete="off" value={text} onChange={(e) => setText(e.target.value)} />
                </label>
                <div className="row2">
                    <button type="button" className="btn" disabled={!!mintBlock || act.busy} onClick={() => void run("mint")}>Mint{k ? ` for ${sats(k * unit)}` : ""}</button>
                    <button type="button" className="btn" disabled={!!mergeBlock || act.busy} onClick={() => void run("merge")}>Merge{k ? ` for ${sats(k * unit)}` : ""}</button>
                </div>
                {mintBlock && <p className="hint">Mint: {mintBlock}.</p>}
                {mergeBlock && <p className="hint">Merge: {mergeBlock}.</p>}
                <ActionStatus s={act} />
        </TradeDisclosure>
    );
}

function OrderForm({ m, chain, session, onChanged, initialChoice, disclosureRef }: Live & {
    initialChoice: TradeChoice;
    disclosureRef: Ref<HTMLDetailsElement>;
}) {
    const { config, holdings, refreshHoldings } = useApp();
    const unit = BigInt(m.terms!.unitSats);
    const [side, setSide] = useState<Side>(initialChoice.side);
    const [outcome, setOutcome] = useState<Outcome>(initialChoice.outcome);
    const [priceText, setPrice] = useState("");
    const [sizeText, setSize] = useState("1");
    const [minText, setMin] = useState("");
    const [expiry, setExpiry] = useState("close");
    const [allowLate, setAllowLate] = useState(false);
    const [custom, setCustom] = useState("");
    const act = useAction();
    const price = count(priceText);
    const size = count(sizeText);
    const autoMin = price ? minFillFor(price) : null;
    const minFill = minText ? count(minText) : autoMin;
    const label = m.outcomes[outcome === "yes" ? 0 : 1];
    const held = holdings?.assets.get(assetOf(m, outcome)) ?? 0n;
    const deadline = orderExpiry(expiry, m.terms!.closeAtUnix, custom, Date.now());
    const lateNotice = "Confirm that your order can still fill after market close.";
    const quote = m.book[outcome];

    let blocker: string | null = null;
    if (!price || price >= unit) blocker = `Price must be 1 to ${n(unit - 1n)} sats per share`;
    else if (!size) blocker = "Enter a whole number of shares";
    else if (!minFill || minFill > size) blocker = "Smallest partial fill must be between 1 and your number of shares";
    else if (offerTooSmall({ priceSats: price, minFill }, size)) {
        blocker = size * price < MIN_BET_SATS ? `Minimum order is ${sats(MIN_BET_SATS)}`
            : `Smallest partial fill must be worth at least ${sats(MIN_BET_SATS)}: ${n(minFillFor(price))} shares at this price`;
    } else if (deadline.error) blocker = deadline.error;
    else if (deadline.afterClose && !allowLate) blocker = lateNotice;
    else if (side === "buy" && holdings && holdings.plainSats < size * price + 2n * CARRIER_SATS) {
        blocker = `You need ${sats(size * price + 2n * CARRIER_SATS)}, including the order deposit and wallet change`;
    } else if (!holdings) blocker = "Checking your wallet balance…";
    else if (side === "sell" && held < size) blocker = `You only have ${n(held)} ${label} ${held === 1n ? "share" : "shares"}`;
    const crosses = !!price && (side === "buy" ? !!quote.ask && price >= BigInt(quote.ask) : !!quote.bid && price <= BigInt(quote.bid));

    const submit = () => act.run(async (step) => {
        step(VERIFYING);
        const terms = await verifiedTerms(chain, config, m);
        await requireTrading(m);
        const checked = orderExpiry(expiry, terms.closeAt.toString(), custom, Date.now());
        if (checked.error) throw new Error(checked.error);
        if (checked.afterClose && !allowLate) throw new Error(lateNotice);
        step("Placing your order");
        const r = await postOrder(chain, session, config, m, terms, { side, outcome, price: price!, size: size!, minFill: minFill!, expiresAt: checked.expiresAt });
        setAllowLate(false);
        void refreshHoldings();
        onChanged();
        if (r.registerError) throw new Error(`Your order is funded (tx ${short(r.txid)}) but the listing is unconfirmed. Open Portfolio to check the original order. ${r.registerError}`);
        return <>Order posted: {side === "buy" ? "bet on" : "cash out"} {n(size!)} {label} at {n(price!)} sats. <Txid txid={r.txid} /></>;
    });

    return (
        <TradeDisclosure id="custom-price" title="Set your own price" elementRef={disclosureRef}>
            <p className="muted small">Choose a price and a deadline. You can cancel any unfilled amount from Portfolio.</p>
            <Seg name="Order side" value={side} options={[["buy", "Bet"], ["sell", "Cash out"]] as const} onChange={(v) => setSide(v)} />
            <Seg name="Order outcome" value={outcome} options={outcomeOptions(m)} onChange={(v) => setOutcome(v)} />
            <div className="row2">
                <label className="field">
                    <span>Price per share (sats)</span>
                    <input inputMode="numeric" autoComplete="off" value={priceText} onChange={(e) => setPrice(e.target.value)} placeholder={`1–${n(unit - 1n)}`} />
                    <small className="muted">{price ? `${pct(price, unit)} chance` : " "}</small>
                </label>
                <label className="field">
                    <span>Shares</span>
                    <input inputMode="numeric" autoComplete="off" value={sizeText} onChange={(e) => setSize(e.target.value)} />
                </label>
            </div>
            <div className="row2">
                <label className="field">
                    <span>Smallest partial fill (shares)</span>
                    <input inputMode="numeric" autoComplete="off" value={minText} onChange={(e) => setMin(e.target.value)} placeholder={autoMin && price ? `${n(autoMin)} (${sats(autoMin * price)})` : ""} />
                </label>
                <label className="field">
                    <span>Expires</span>
                    <select value={expiry} onChange={(e) => { setExpiry(e.target.value); setAllowLate(false); }}>
                        {ORDER_EXPIRIES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                    </select>
                </label>
            </div>
            {expiry === "custom" && (
                <label className="field">
                    <span>Expires at (local time)</span>
                    <input type="datetime-local" value={custom} onChange={(e) => { setCustom(e.target.value); setAllowLate(false); }} />
                </label>
            )}
            {!deadline.error && (
                <div key={expiry} className="order-deadline" data-late={deadline.afterClose}>
                    <div>
                        <strong>{deadline.afterClose ? "Expires after close" : "Order expires"}</strong>
                        <time dateTime={fromUnix(deadline.expiresAt).toISOString()}>{when(fromUnix(deadline.expiresAt))}</time>
                    </div>
                    {deadline.afterClose && (
                        <label className="check">
                            <input type="checkbox" checked={allowLate} onChange={e => setAllowLate(e.target.checked)} />
                            I accept that this order can fill even after the result is known. Trading closes {when(m.closeAt)}.
                        </label>
                    )}
                    <div>
                        <strong>{config.autoClaim ? "Automatic return" : "Return after expiry"}</strong>
                        <p>{config.autoClaim
                            ? "Remaining sats and shares return to this wallet after expiry, even while you’re offline."
                            : "Cancel from Portfolio to return any remaining sats and shares to your wallet."}</p>
                    </div>
                </div>
            )}
            {price && size ? (
                <div className="order-funds">
                    <dl className="trade-totals">
                        <div>
                            <dt>{side === "buy" ? "Order budget" : "Shares set aside"}</dt>
                            <dd>{side === "buy" ? sats(size * price) : n(size) + " " + label}</dd>
                        </div>
                        <div><dt>Refundable deposit</dt><dd>{sats(CARRIER_SATS)}</dd></div>
                        <div className="trade-total">
                            <dt>{side === "buy" ? "Total set aside" : "Proceeds if fully sold"}</dt>
                            <dd>{sats(size * price + (side === "buy" ? CARRIER_SATS : 0n))}</dd>
                        </div>
                    </dl>
                    <p className="trade-caption">{side === "buy" ? "Purchased shares" : "Sale proceeds"} stay in the order until the last fill, cancellation or expiry.</p>
                </div>
            ) : null}
            {crosses && <p className="notice warn">A current offer is already at this price or better. Use the trade ticket above for an immediate fill.</p>}
            {blocker && blocker !== lateNotice && <p className="hint">{blocker}</p>}
            <button type="button" className="btn primary wide" disabled={!!blocker || act.busy} onClick={() => void submit()}>
                {price && size ? `Post order: ${side === "buy" ? "bet on" : "cash out"} ${n(size)} ${label} at ${n(price)} sats` : "Post order"}
            </button>
            <ActionStatus s={act} />
        </TradeDisclosure>
    );
}

function MyOrders({ m, onChanged, session, offers, trading, now }: Live & { offers?: OfferJson[]; trading: boolean; now: number }) {
    const mine = offers?.filter((o) => o.terms.makerScript === session.script && o.status === "open") ?? [];
    if (!mine.length) return null;
    return (
        <Panel title={`Open orders (${mine.length})`} className="trade-surface trade-orders">
            <ul>
                {mine.map((o) => {
                    const label = `${o.terms.side === "buy" ? "Bet on" : "Cash out"} ${m.outcomes[o.outcome === "yes" ? 0 : 1]}`;
                    const expiry = o.terms.expiresAtUnix === "0" ? null : fromUnix(o.terms.expiresAtUnix);
                    const expired = expiry && expiry.getTime() <= now;
                    return (
                        <li key={o.id}>
                            <div>
                                <strong>{label}</strong>
                                <p>{n(o.remaining)} {o.remaining === "1" ? "share" : "shares"} left at {sats(o.terms.priceSats)} each</p>
                                <p>{expired ? "Expired · return pending" : expiry ? <>Expires <Time t={expiry} now={now} /></> : "No expiry"}</p>
                                {!expired && (!trading || !expiry || expiry.getTime() > Date.parse(m.closeAt)) && (
                                    <p className="account-order-warning">{trading ? "Can fill after market close" : "Still fillable until expiry or cancellation"}</p>
                                )}
                            </div>
                            <CancelButton o={o} label={`${label} @ ${o.terms.priceSats}`} onDone={onChanged} />
                        </li>
                    );
                })}
            </ul>
        </Panel>
    );
}

export function CancelButton({ o, label, onDone }: { o: OfferJson; label: string; onDone(): void }) {
    const { chain, session, refreshHoldings } = useApp();
    const act = useAction();
    if (!chain || !session) return null;
    const cancel = () => act.run(async (step) => {
        step("Cancelling");
        const r = await logged(chain, session, { kind: "cancel", label: `Cancel ${label}`, marketId: o.marketId, outcome: o.outcome },
            (ctx) => cancelFresh(ctx, session.party, o));
        await refreshOffers([o.id]);
        onDone();
        void refreshHoldings();
        return <>Cancelled. <Txid txid={r.txid} /></>;
    });
    return (
        <>
            <button type="button" className="btn small" disabled={act.busy} onClick={() => void cancel()}>{act.busy ? "Cancelling…" : "Cancel"}</button>
            <ActionStatus s={act} />
        </>
    );
}

function Resolve({ m, chain, session, onChanged, now }: Live & { now: number }) {
    const { config } = useApp();
    const [outcome, setOutcome] = useState<BinaryOutcome>("yes");
    const [note, setNote] = useState("");
    const [sure, setSure] = useState(false);
    const [unsent, setUnsent] = useState<CertificateJson | null>(null);
    const act = useAction();
    const early = now < Number(m.terms!.closeAtUnix) * 1000;
    const resolve = () => act.run(async (step) => {
        step(VERIFYING);
        const terms = await verifiedTerms(chain, config, m);
        step("Signing the attestation and resolving the vault");
        const r = await resolveAsOracle(chain, session, m, terms, outcome, note.trim());
        onChanged();
        setUnsent(r.postError ? r.certificate : null);
        if (!r.txid && r.postError) throw new Error(`The resolve transaction failed (${r.resolveError}) and the server refused the certificate (${r.postError}).`);
        return (
            <>
                {r.txid ? <>Vault resolved to {outcomeName(m, outcome)}. <Txid txid={r.txid} /></> : <>The resolve transaction failed: {r.resolveError}. The server's keeper can submit it from your certificate.</>}
                {r.postError ? ` The server refused the certificate: ${r.postError}.` : " Certificate delivered to the server."}
            </>
        );
    });
    const resend = () => act.run(async () => {
        const { postError } = await sendCertificate(m.id, unsent!);
        if (postError) throw new Error(postError);
        setUnsent(null);
        onChanged();
        return "Certificate delivered to the server.";
    });
    return (
        <Panel title="Resolve this market" className="resolve">
            <p className="muted small">This wallet holds the market's oracle key. Your signature decides the payout and is final and public.</p>
            {early && <p className="notice warn">The vault accepts a resolution only after close time ({when(fromUnix(m.terms!.closeAtUnix))}).</p>}
            <fieldset className="choices">
                <legend>Outcome</legend>
                {(["yes", "no", "invalid"] as const).map((o) => (
                    <label key={o} className="radio">
                        <input type="radio" name="resolve-outcome" value={o} checked={outcome === o} onChange={() => setOutcome(o)} />
                        {o === "invalid" ? "Invalid: every share pays half" : `${outcomeName(m, o)} wins`}
                    </label>
                ))}
            </fieldset>
            <label className="field">
                <span>Note (part of the signed evidence)</span>
                <textarea rows={2} maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} />
            </label>
            <label className="check">
                <input type="checkbox" checked={sure} onChange={(e) => setSure(e.target.checked)} /> I understand this cannot be undone.
            </label>
            <button type="button" className="btn danger wide" disabled={!sure || early || act.busy} onClick={() => void resolve()}>
                Sign and resolve: {outcomeName(m, outcome)}
            </button>
            {unsent && <button type="button" className="btn wide" disabled={act.busy} onClick={() => void resend()}>Re-send certificate</button>}
            <ActionStatus s={act} />
        </Panel>
    );
}
