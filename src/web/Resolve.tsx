import { hex } from "@scure/base";
import { useMemo, useState } from "react";
import { verifyCertificate } from "../core/certificate.js";
import type { BinaryOutcome } from "../core/payout.js";
import type { MarketJson } from "../shared/api.js";
import type { Chain, Session } from "./chain.js";
import { useApp } from "./ctx.js";
import { sats, short, when } from "./format.js";
import { oracleKeyFor, resolveAsOracle, retryResult, signedResult } from "./resolution.js";
import { useLog } from "./txlog.js";
import { ActionStatus, Panel, Txid, outcomeName, useAction, useReviewTarget } from "./ui.js";
import "./resolve.css";

interface Props {
    m: MarketJson;
    session: Session;
    chain: Chain;
    now: number;
    unsettled: boolean;
    onChanged(): void;
}

export function Resolve({ m, chain, session, onChanged, now, unsettled }: Props) {
    const { config } = useApp();
    const [outcome, setOutcome] = useState<BinaryOutcome | null>(null);
    const [note, setNote] = useState("");
    const [sure, setSure] = useState(false);
    const act = useAction();
    const review = useReviewTarget("result");
    const log = useLog(session.script);
    const signer = oracleKeyFor(session, m)?.key;
    const saved = log.find(e => e.marketId === m.id && signedResult(e, config));
    const recorded = m.resolution.certificate;
    const serverCopy = recorded && recorded.signer === signer ? recorded : null;
    const certificate = saved?.result?.certificate ?? serverCopy;
    const terms = m.terms!;
    const matches = useMemo(() => {
        if (!certificate || certificate.signer !== signer) return false;
        try {
            return verifyCertificate({ binding: hex.decode(terms.binding), oracleKeys: [hex.decode(certificate.signer)] }, certificate);
        } catch {
            return false;
        }
    }, [certificate, signer, terms.binding]);
    if (!signer) return null;
    if (saved || serverCopy) {
        if (!certificate || !matches) return (
            <Panel focusRef={review} title="Check your result" className="resolve">
                <p className="notice warn" role="alert">The signature does not match this market. Keep the saved wallet data and check the published certificate.</p>
            </Panel>
        );
        const delivered = saved?.status === "delivered" || serverCopy?.signature === certificate.signature;
        const settled = m.vault.phase === "resolved" && m.vault.outcome === certificate.outcome;
        const conflict = (m.vault.outcome && m.vault.outcome !== certificate.outcome) ||
            (recorded && recorded.outcome !== certificate.outcome) || (serverCopy && serverCopy.signature !== certificate.signature);
        const txid = log.find(e => e.kind === "resolve" && e.marketId === m.id && e.outcome === certificate.outcome &&
            e.status === "confirmed" && e.txid)?.txid;
        const resend = () => act.run(async step => {
            step("Checking the original certificate");
            await retryResult(chain, session, config, saved!.id);
            onChanged();
            return null;
        });
        return (
            <Panel focusRef={review} title="Your signed result" className="resolve signed-result">
                <h3>{certificate.outcome === "invalid" ? "50/50 split" : outcomeName(m, certificate.outcome) + " wins"}</h3>
                <ol className="result-progress" aria-label="Result status">
                    {([[true, "Signed"], [delivered, "Delivered"], [settled, "Settled"]] as const).map(([done, label]) => (
                        <li key={label} data-done={done}>
                            <span aria-hidden="true">{done ? "✓" : "·"}</span>{label}
                            <span className="sr-only">{done ? " complete" : " pending"}</span>
                        </li>
                    ))}
                </ol>
                <div role="status" className="result-status">
                    <strong>{delivered ? "Certificate delivered" : "Certificate saved in this browser"}</strong>
                    <p>{conflict ? "The recorded decision differs from this signature." : settled ? "The vault recorded this result."
                        : "Waiting for the vault to confirm the result."}</p>
                </div>
                {!delivered && saved && !conflict && <>
                    <p className="muted small">Delivery retries while this wallet is open. Keep this browser’s data until it succeeds.</p>
                    {saved.error && !act.error && <p className="error">{saved.error}</p>}
                    <button className="btn wide" type="button" disabled={act.busy} onClick={() => void resend()}>Retry delivery</button>
                </>}
                <dl className="result-proof">
                    <dt>Evidence</dt><dd className="mono" title={certificate.evidenceDigest}>{short(certificate.evidenceDigest)}</dd>
                    <dt>Signer</dt><dd className="mono" title={certificate.signer}>{short(certificate.signer)}</dd>
                    {txid && <><dt>Vault transaction</dt><dd><Txid txid={txid} /></dd></>}
                </dl>
                <ActionStatus s={act} />
            </Panel>
        );
    }
    if (!unsettled) return null;
    const early = now < Number(terms.closeAtUnix) * 1000;
    const resolve = () => act.run(async step => {
        if (!outcome || !sure || early) return null;
        await resolveAsOracle(chain, session, config, m, outcome, note.trim(), step);
        onChanged();
        return null;
    });
    const unit = BigInt(terms.unitSats);
    return (
        <Panel focusRef={review} title="Resolve this market" className="resolve">
            <p className="muted small">This wallet holds the resolver key. Your signed decision is public and determines the payout.</p>
            {early && <p className="notice warn">Signing opens after trading closes on {when(m.closeAt)}.</p>}
            <fieldset className="result-choices" disabled={act.busy}>
                <legend>Choose the result</legend>
                {(["yes", "no", "invalid"] as const).map(o => (
                    <label key={o}>
                        <input type="radio" name="resolve-outcome" value={o} checked={outcome === o}
                            onChange={() => { setOutcome(o); setSure(false); }} />
                        <span>{o === "invalid" ? "Invalid · 50/50 split" : outcomeName(m, o) + " wins"}</span>
                        <small aria-hidden="true">{sats(o === "invalid" ? unit / 2n : unit)}</small>
                    </label>
                ))}
            </fieldset>
            <p className="muted small">Amounts are per winning share. A split pays both sides equally.</p>
            <label className="field">
                <span>Note (optional)</span>
                <textarea rows={2} maxLength={500} disabled={act.busy} value={note}
                    onChange={e => { setNote(e.target.value); setSure(false); }} />
                <small className="muted">Only a digest of your evidence is sent.</small>
            </label>
            <label className="check">
                <input type="checkbox" checked={sure} disabled={!outcome || act.busy} onChange={e => setSure(e.target.checked)} />
                I understand this cannot be undone.
            </label>
            <button type="button" className="btn danger wide" disabled={!outcome || !sure || early || act.busy || m.status !== "closed"} onClick={() => void resolve()}>
                {outcome ? "Sign and resolve: " + outcomeName(m, outcome) : "Select a result to sign"}
            </button>
            <ActionStatus s={act} />
        </Panel>
    );
}
