import { useEffect, useRef, useState } from "react";
import type { MarketJson, Outcome } from "../../shared/api.js";
import { demoDefinition, demoOutcome } from "../../shared/demo.js";
import { api } from "../api.js";
import { claimReceipt } from "../../core/claimBox.js";
import { verifiedTerms } from "../verify.js";
import { useApp } from "../ctx.js";
import { loadRound, PRICE, ROUND_MS, startRound, ticketKey, type DemoRound } from "../demoRound.js";
import { errMsg, n } from "../format.js";
import { Link, useNow } from "../ui.js";
import { Racer, SprintTrack } from "../SprintTrack.js";
import "../sprint.css";

const racers = { yes: "Comet", no: "Volt" };
const labels = ["Fund", "Open market", "Buy share", "Resolve", "Pay out"];
const progress = { funding: 0, creating: 1, listing: 2, buying: 2, watching: 3 };
type Receipt = Awaited<ReturnType<typeof claimReceipt>>;

export function Demo() {
    const { chain, config } = useApp();
    const key = ticketKey(config);
    const [round, setRound] = useState<DemoRound | null>(() => loadRound(key));
    const [pick, choose] = useState<Outcome>(round?.pick ?? "yes");
    const [market, setMarket] = useState<MarketJson>();
    const [paid, setPaid] = useState<Receipt>();
    const [pauseAt, setPauseAt] = useState<number | null>(null);
    const [error, setError] = useState("");
    const [issue, setIssue] = useState("");
    const [saved, setSaved] = useState(true);
    const busy = useRef(false);
    const now = useNow(1000);
    const unit = Number(config.unitSats);
    const winner = market?.vault.phase === "resolved" ? market.vault.outcome : null;
    const remaining = round?.closeAt ? Math.max(0, Math.ceil((round.closeAt - now) / 1000)) : null;
    const step = paid ? 5 : winner ? 4 : round ? progress[round.phase] : -1;
    const watching = !!round?.tradeTxid;
    const racing = watching && !winner && remaining !== null;
    const position = racing ? Math.max(.02, 1 - remaining * 1000 / ROUND_MS) : 0;
    const paused = pauseAt !== null;

    useEffect(() => {
        if (!chain || !round?.tradeTxid || paid) return;
        let done = false;
        let timer: ReturnType<typeof setTimeout>;
        const poll = async () => {
            try {
                const m = await api<MarketJson>("/api/markets/" + round.id);
                if (done) return;
                if (m.vaultTxid !== round.vaultTxid || m.id !== round.id) throw new Error("This market does not match your ticket.");
                setMarket(m);
                if (m.vault.phase === "resolved" && m.vault.outcome) {
                    if (m.vault.outcome !== "invalid" && m.vault.outcome !== demoOutcome(round.vaultTxid!)) {
                        throw new Error("The result does not match the vault funding transaction.");
                    }
                    if (!round.tradeTxid || !round.boxScript || !round.buyerScript) throw new Error("The saved demo ticket is incomplete.");
                    const terms = await verifiedTerms(chain, config, m);
                    const confirmed = await claimReceipt(chain, terms, m.vault.outcome, {
                        txid: round.tradeTxid, vout: round.boxVout ?? 1, script: round.boxScript,
                        ownerScript: round.buyerScript, side: round.pick, quantity: 1n,
                    });
                    if (!done && confirmed) setPaid(confirmed);
                }
                if (!done) setIssue("");
            } catch (e) {
                if (!done) setIssue(errMsg(e));
            } finally {
                if (!done) timer = setTimeout(poll, 2000);
            }
        };
        void poll();
        return () => { done = true; clearTimeout(timer); };
    }, [chain, round, paid, config]);

    async function run() {
        if (!chain || busy.current || round) return;
        busy.current = true;
        try {
            await startRound(chain, config, pick, update => {
                setRound(update);
                if (update.tradeTxid) {
                    try { localStorage.setItem(key, JSON.stringify(update)); setSaved(true); }
                    catch { setSaved(false); }
                }
            });
        } catch (e) { setError(errMsg(e)); }
        finally { busy.current = false; }
    }

    function reset() {
        try { localStorage.removeItem(key); } catch { setSaved(false); }
        setError(""); setIssue(""); setRound(null); setPaid(undefined); setMarket(undefined); setPauseAt(null);
    }

    const heading = error && !watching ? "Round interrupted" : paid ? (winner === pick ? "You won!" : winner === "invalid" ? "Even split" : "Race complete")
        : winner ? "Checking payout" : watching ? (remaining ? "You're in the race" : "Checking the result")
        : round ? ["Funding wallets", "Opening market", "Listing your share", "Buying your share"][["funding", "creating", "listing", "buying"].indexOf(round.phase)]
        : "Pick the winner";
    const details = [
        ["Issue", round?.genesisTxid], ["Vault", round?.vaultTxid], ["Order", round?.offerTxid], ["Trade", round?.tradeTxid],
        ...(paid?.commitments ?? []).map(id => ["Renewal", id]), ["Return", paid?.txid],
    ];
    return (
        <section className="sprint">
            <header className="sprint-title">
                <div><p>Interactive demo</p><h1>Arkade Sprint</h1></div>
                <Link to="/markets">Browse markets <span aria-hidden="true">↗</span></Link>
            </header>
            <div className="sprint-grid">
                <div className="sprint-visual">
                    <SprintTrack progress={pauseAt ?? position} result={winner} paused={paused}/>
                    <div className="sprint-timing">{winner ? (winner === "invalid" ? "Split decision" : racers[winner] + " wins") :
                        remaining === null ? "Simulated race" : remaining ? "Closes in " + remaining + "s" : "Market closed"}</div>
                    {racing && <button className="sprint-pause" type="button" onClick={() => setPauseAt(paused ? null : position)}>{paused ? "Play animation" : "Pause animation"}</button>}
                </div>
                <section className="sprint-ticket" aria-label="Prediction ticket">
                    <h2 role="status" key={heading}>{heading}</h2>
                    {!round ? <>
                        <p>Buy one share with test sats. If your racer wins, your demo wallet collects automatically.</p>
                        <div className="sprint-choices">
                            {(["yes", "no"] as const).map(side =>
                                <button type="button" aria-pressed={pick === side} className={side} key={side} onClick={() => choose(side)}>
                                    <svg viewBox="0 0 170 57" aria-hidden="true"><Racer team={side}/></svg>
                                    {racers[side]}<span aria-hidden="true"/>
                                </button>)}
                        </div>
                    </> : <div className={`sprint-pick ${pick}`}>
                        <svg viewBox="0 0 170 57" aria-hidden="true"><Racer team={pick}/></svg>
                        <span>Your pick<strong>{racers[pick]}</strong></span>
                        <span>{winner ? winner === pick ? "Winner" : winner === "invalid" ? "Split" : "Runner-up" : watching ? "1 share" : "Preparing"}</span>
                    </div>}
                    <dl>
                        <div><dt>Share price</dt><dd>{n(PRICE)} sats</dd></div>
                        {!paid && <div><dt>Refundable deposit</dt><dd>330 sats</dd></div>}
                        <div><dt>{paid ? "Payout" : "Payout if you win"}</dt><dd>{n(String(paid?.payout ?? unit))} sats</dd></div>
                        {paid && <div><dt>Net result</dt><dd data-testid="net-result">{paid.payout > Number(PRICE) ? "+" : ""}{n(String(paid.payout - Number(PRICE)))} sats</dd></div>}
                    </dl>
                    {!round && <button type="button" className="sprint-action" disabled={!chain} onClick={() => void run()}>{chain ? "Back " + racers[pick] + " for " + n(PRICE) + " sats" : "Connecting to regtest…"}</button>}
                    {(paid || (error && !watching)) && <button type="button" className="sprint-action" onClick={reset}>New race</button>}
                    <p className="sprint-note">{paid ? `Verified ${n(String(paid.payout + paid.carrier))} sats returned, including the ${paid.carrier}-sat deposit.`
                        : watching && !saved ? "This browser could not save your ticket. Keep this tab open to see the payout."
                        : watching ? "Your share is held for automatic payout. You can close this tab and return on this device."
                        : round ? "Keep this tab open while both demo wallets sign." : "About " + ROUND_MS / 1000 + " seconds · No wallet required"}</p>
                    {(error || issue) && <p className="sprint-error" role="alert">{issue ? "Rechecking. " + issue : error}</p>}
                </section>
                <div className="sprint-steps">
                    <ol aria-label="Prediction progress">
                        {labels.map((label, i) => <li key={label} aria-current={step === i ? "step" : undefined} className={step > i ? "complete" : ""}>
                            <span>{step > i ? "✓" : i+1}</span>{label}
                        </li>)}
                    </ol>
                    <p>{!round ? "Two temporary wallets will use regtest coins. Your saved wallet stays separate." :
                        paid ? "Your ticket settled on Arkade while the demo wallets were offline." :
                        winner ? "The vault has resolved. Checking the return to your wallet on Arkade." :
                        watching ? (remaining ? "Both demo wallets are offline. The oracle signs the result after close." : "Waiting for a signed result and the vault transaction.") :
                        "Creating a funded prediction market and matching your order on Arkade."}</p>
                </div>
            </div>
            <details className="sprint-details">
                <summary>How the race works{watching && " · Transaction receipts"}</summary>
                <p>{demoDefinition(0).rules} The result and payout use real regtest transactions. A 330-sat deposit travels with the share and comes back even if your racer loses. Demo wallet keys are discarded after the trade.</p>
                {details.map(([label, id]) => id && <div key={id}><b>{label}</b><code>{id}</code></div>)}
                {watching && <Link to={"/markets/" + round.id}>View this market</Link>}
            </details>
        </section>
    );
}
