import { hex } from "@scure/base";
import { useRef, useState, type ReactNode } from "react";
import { CARRIER_SATS } from "../../core/actions.js";
import { MAX_TIMEOUT_AFTER_CLOSE_SECONDS, type MarketJson } from "../../shared/api.js";
import { ApiError, api, enc } from "../api.js";
import { MAX_SETS, VAULT_BASE_SATS, clearDraft, loadDraft, runCreate, saveDraft, type Chain, type CreateDraft, type Session } from "../chain.js";
import { useApp } from "../ctx.js";
import { Journey, PageTitle, WalletGate } from "../Flow.js";
import { duration, fromUnix, n, sats, when } from "../format.js";
import { isAttestorKey } from "../keystore.js";
import { ActionStatus, Panel, Txid, navigate, useAction, useNow } from "../ui.js";
import "../create.css";

const MAX_QUESTION = 300;
const MAX_RULES = 10_000;
const MAX_LABEL = 40;
const MIN_LEAD_SECONDS = 300;
const MIN_LIST_SECONDS = 60;
const DAY = 86_400;
const DEFAULT_TIMEOUT_DAYS = 30;
const CATEGORIES = ["Crypto", "Politics", "Sports", "Economics", "Science", "Culture"];
const STEPS = ["Define market", "Issue shares", "Fund vault", "Publish"];

const pad = (x: number) => String(x).padStart(2, "0");
const localInput = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
const unixOf = (local: string) => Math.floor(new Date(local).getTime() / 1000);
const checkpoint = (draft: CreateDraft) => draft.vaultTxid ? 3 : draft.genesisTxid && draft.assets ? 2 : 1;
const canList = (draft: CreateDraft, now: number) => Number(draft.definition.closeAtUnix) >= now / 1000 + MIN_LIST_SECONDS;

async function withDraftLock(script: string, work: () => Promise<void>): Promise<void> {
    if (!navigator.locks) return work();
    return navigator.locks.request(`apm.create.${script}`, { ifAvailable: true }, async (lock) => {
        if (!lock) throw new Error("Market creation is already running in another tab.");
        await work();
    });
}

function readDraft(script: string): CreateDraft | null {
    const draft = loadDraft(script);
    if (!draft) return null;
    if (typeof draft.marketId !== "string" || typeof draft.network !== "string" || typeof draft.definition?.question !== "string" ||
        !draft.definition?.outcomes?.every(label => typeof label === "string") || draft.definition.outcomes.length !== 2 ||
        !/^\d+$/.test(draft.unitSats) || !/^\d+$/.test(draft.definition.closeAtUnix) || !/^\d+$/.test(draft.definition.timeoutAtUnix)) {
        throw new Error("Invalid saved draft.");
    }
    return draft;
}

async function alreadyPublished(draft: CreateDraft): Promise<MarketJson | null> {
    let market: MarketJson;
    try {
        market = await api<MarketJson>(`/api/markets/${enc(draft.marketId)}`);
    } catch (error) {
        if (error instanceof ApiError && error.status === 404) return null;
        throw error;
    }
    if (market.genesisTxid !== draft.genesisTxid || market.vaultTxid !== draft.vaultTxid || market.id !== draft.marketId) {
        throw new Error("The published market does not match your saved transactions. Your draft has been kept.");
    }
    return market;
}

export function CreatePage() {
    const { session, chain } = useApp();
    return (
        <div className="create-page stack">
            <PageTitle eyebrow="Market studio" title="Create a market" art="create" />
            {session && chain ? <Creator key={session.script} session={session} chain={chain} /> : (
                <div className="create-gate stack">
                    <p className="muted">Set the question and its payout rules, then launch with bitcoin from your Arkade wallet.</p>
                    <WalletGate action="create a market" />
                </div>
            )}
        </div>
    );
}

function Creator({ session, chain }: { session: Session; chain: Chain }) {
    const { config, refreshHoldings } = useApp();
    const [saved] = useState(() => {
        try {
            return { draft: readDraft(session.script), failed: false };
        } catch {
            return { draft: null, failed: true };
        }
    });
    const [draft, setDraft] = useState(saved.draft);
    const now = useNow(30_000);
    const act = useAction();
    const inProgress = useRef(false);
    const run = (d: CreateDraft, isNew: boolean) => {
        if (inProgress.current) return;
        inProgress.current = true;
        void act.run(async (step) => {
            try {
                await withDraftLock(session.script, async () => {
                    const persisted = readDraft(session.script);
                    if ((isNew && persisted) || (!isNew && persisted?.marketId !== d.marketId)) {
                        setDraft(persisted);
                        throw new Error("The saved draft changed in another tab. Review the current draft before continuing.");
                    }
                    const selected = persisted ?? d;
                    const active = selected.vaultTxid ? selected : { ...selected, vaultVersion: 3 as const };
                    if (active.network !== config.network) throw new Error(`Open this draft on ${active.network} to continue.`);
                    if (!active.vaultTxid && !canList(active, Date.now())) throw new Error("The close time has passed or is too near. The vault was not funded.");
                    if (isNew || active.vaultVersion !== selected.vaultVersion) saveDraft(session.script, active);
                    setDraft(active);
                    if (active.vaultTxid) step("Checking publication");
                    let market = active.vaultTxid ? await alreadyPublished(active) : null;
                    if (market) clearDraft(session.script);
                    else {
                        if (!canList(active, Date.now())) throw new Error("This funded draft is not listed. Its close time has passed or is too near to publish.");
                        market = await runCreate(chain, session, active, (message) => {
                            setDraft(readDraft(session.script) ?? active);
                            step(message);
                        });
                    }
                    void refreshHoldings();
                    if (location.pathname === "/create") navigate(`/markets/${enc(market.id)}`);
                });
                return null;
            } catch (error) {
                try { setDraft(readDraft(session.script)); } catch { setDraft(d); }
                throw error;
            } finally {
                inProgress.current = false;
            }
        });
    };
    if (saved.failed) return <p className="notice danger" role="alert">Your saved draft could not be opened. Keep this browser's data so any funding information is preserved.</p>;
    if (!draft) return <Form session={session} action={act} onStart={(d) => run(d, true)} />;

    const late = !canList(draft, now);
    const wrongNetwork = draft.network !== config.network;
    const current = checkpoint(draft);
    return (
        <>
            <Journey steps={STEPS} current={current} label="Market creation" />
            <Panel title={act.busy ? "Creating market" : "Unfinished market"} className="create-resume ticket">
                <p className="create-resume-question">{draft.definition.question}</p>
                <p className="muted">
                    {current === 3 ? "Your vault is funded. The remaining step is to publish the market."
                        : current === 2 ? `Your shares were issued. Funding the vault will lock ${sats(VAULT_BASE_SATS + BigInt(draft.unitSats))}.`
                            : "Your market definition is saved on this browser."}
                </p>
                {(draft.genesisTxid || draft.vaultTxid) && (
                    <dl className="create-checkpoints">
                        {draft.genesisTxid && <><dt>Shares issued</dt><dd><Txid txid={draft.genesisTxid} /></dd></>}
                        {draft.vaultTxid && <><dt>Vault funded</dt><dd><Txid txid={draft.vaultTxid} /></dd></>}
                    </dl>
                )}
                {wrongNetwork && <p className="notice warn">Open this draft on {draft.network} to resume.</p>}
                {late && !act.busy && (
                    <p className="notice warn">
                        The close time ({when(fromUnix(draft.definition.closeAtUnix))}) is too near or has passed.
                        {draft.vaultTxid ? " You can still check whether the market was already published." : " This draft cannot fund a new vault."}
                    </p>
                )}
                <ActionStatus s={act} />
                {!act.busy && (
                    <div className="row-actions">
                        <button className="btn primary" type="button" disabled={wrongNetwork || (late && !draft.vaultTxid)} onClick={() => run(draft, false)}>
                            {late && draft.vaultTxid ? "Check publication" : "Resume"}
                        </button>
                        <button className="btn ghost" type="button" onClick={() => {
                            if (!window.confirm(draft.vaultTxid
                                ? "This vault is funded. Clearing the draft will remove the local record and leave its collateral locked. Clear it anyway?"
                                : "Clear this unfinished market from this browser?")) return;
                            void act.run(async () => {
                                await withDraftLock(session.script, async () => {
                                    const latest = readDraft(session.script);
                                    if (JSON.stringify(latest) !== JSON.stringify(draft)) {
                                        setDraft(latest);
                                        throw new Error("The saved draft changed. Review it before clearing.");
                                    }
                                    clearDraft(session.script);
                                    setDraft(null);
                                });
                                return null;
                            });
                        }}>Clear local draft</button>
                    </div>
                )}
            </Panel>
        </>
    );
}

function Field({ name, label, error, help, children }: { name: string; label: string; error?: string; help?: ReactNode; children: ReactNode }) {
    return (
        <div className="field create-field">
            <label htmlFor={name}>{label}</label>
            {children}
            {help && <small className="muted" id={`${name}-help`}>{help}</small>}
            {error && <small className="create-error" id={`${name}-error`}>{error}</small>}
        </div>
    );
}

function Preview({ question, category, outcomes, close, timeout, self }: {
    question: string; category: string; outcomes: [string, string]; close: number; timeout: number; self: boolean;
}) {
    return (
        <article className="create-preview" aria-label="Market preview">
            <p className="create-preview-tag">{category || "Custom market"}</p>
            <p className="create-preview-question">{question || "Your market question"}</p>
            <div className="create-outcomes">
                <span>{outcomes[0] || "Outcome A"}</span>
                <span>{outcomes[1] || "Outcome B"}</span>
            </div>
            <dl className="create-preview-dates">
                <dt>Trading closes</dt><dd>{Number.isFinite(close) ? when(fromUnix(close)) : "Choose a close time"}</dd>
                <dt>50/50 fallback</dt><dd>{Number.isFinite(timeout) ? when(fromUnix(timeout)) : "Choose a fallback time"}</dd>
                <dt>Resolved by</dt><dd>{self ? "Your wallet key" : "Designated oracle"}</dd>
            </dl>
        </article>
    );
}

function Form({ session, action, onStart }: { session: Session; action: ReturnType<typeof useAction>; onStart(d: CreateDraft): void }) {
    const { config, holdings, holdingsError, refreshHoldings } = useApp();
    const now = useNow(30_000);
    const horizon = Number(config.maxCloseHorizonSeconds) || 30 * DAY;
    const [question, setQuestion] = useState("");
    const [rules, setRules] = useState("");
    const [labelA, setLabelA] = useState("YES");
    const [labelB, setLabelB] = useState("NO");
    const [category, setCategory] = useState("");
    const [closeAt, setCloseAt] = useState(() => localInput(new Date(Date.now() + Math.min(7 * DAY, horizon) * 1000)));
    const [timeoutText, setTimeoutText] = useState<string | null>(null);
    const [mode, setMode] = useState<"self" | "paste">("self");
    const [pasted, setPasted] = useState("");
    const [touched, setTouched] = useState<Record<string, boolean>>({});
    const [checked, setChecked] = useState(false);
    const unit = BigInt(config.unitSats);
    const lock = VAULT_BASE_SATS + unit;
    const required = lock + CARRIER_SATS;
    const balanceReady = !!holdings && !holdingsError && holdings.plainSats >= required;
    const closeUnix = unixOf(closeAt);
    const timeoutAt = timeoutText ?? (Number.isFinite(closeUnix) ? localInput(fromUnix(closeUnix + DEFAULT_TIMEOUT_DAYS * DAY)) : "");
    const timeoutUnix = unixOf(timeoutAt);
    const oracleKey = mode === "self" ? session.pubkey : pasted.trim().toLowerCase();
    const a = labelA.trim();
    const b = labelB.trim();
    const problems: Record<string, string> = {};
    if (question.trim().length < 10 || question.length > MAX_QUESTION) problems["create-question"] = `Use 10 to ${MAX_QUESTION} characters.`;
    if (!rules.trim() || rules.length > MAX_RULES) problems["create-rules"] = "Add rules that explain how the winning outcome will be decided.";
    if (!a || a.length > MAX_LABEL) problems["create-a"] = `Use 1 to ${MAX_LABEL} characters.`;
    if (!b || b.length > MAX_LABEL) problems["create-b"] = `Use 1 to ${MAX_LABEL} characters.`;
    else if (a.toLowerCase() === b.toLowerCase()) problems["create-b"] = "Give the two outcomes different names.";
    if (!(closeUnix >= now / 1000 + MIN_LEAD_SECONDS && closeUnix <= now / 1000 + horizon)) {
        problems["create-close"] = `Choose a close time between 5 minutes and ${duration(horizon * 1000)} from now.`;
    }
    if (!(timeoutUnix > closeUnix && timeoutUnix <= closeUnix + MAX_TIMEOUT_AFTER_CLOSE_SECONDS)) {
        problems["create-timeout"] = "Choose a fallback time within 365 days after the close.";
    }
    if (mode === "paste" && !isAttestorKey(oracleKey)) {
        problems["create-oracle"] = "Use an x-only key (64 hex characters) or a 0x10/0x11 ECDSA key (68 hex characters).";
    }

    const error = (name: string) => checked || touched[name] ? problems[name] : undefined;
    const control = (name: string, help = false) => ({
        id: name,
        onBlur: () => setTouched((past) => ({ ...past, [name]: true })),
        "aria-invalid": !!error(name),
        "aria-describedby": [help && `${name}-help`, error(name) && `${name}-error`].filter(Boolean).join(" ") || undefined,
    });
    return (
        <>
            <Journey steps={STEPS} current={0} label="Market creation" />
            <form className="create-form" noValidate onSubmit={(e) => {
                e.preventDefault();
                setChecked(true);
                const first = Object.keys(problems)[0];
                if (first) { document.getElementById(first)?.focus(); return; }
                if (!balanceReady || action.busy) return;
                onStart({
                    vaultVersion: 3, marketId: hex.encode(crypto.getRandomValues(new Uint8Array(16))),
                    network: config.network,
                    definition: {
                        question: question.trim(), rules: rules.trim(), outcomes: [a, b], category: category.trim() || null,
                        closeAtUnix: String(closeUnix), timeoutAtUnix: String(timeoutUnix),
                    },
                    oracleKey, unitSats: config.unitSats, exitDelaySeconds: config.exitDelaySeconds,
                });
            }}>
                <div className="stack">
                    <Panel title="Market definition" className="create-section">
                        <Field name="create-question" label="Question" error={error("create-question")}>
                            <input {...control("create-question")} value={question} maxLength={MAX_QUESTION} onChange={(e) => setQuestion(e.target.value)} placeholder="Will … happen by …?" required />
                        </Field>
                        <Field name="create-rules" label="Rules" error={error("create-rules")} help="Name the source of truth and how to decide edge cases.">
                            <textarea {...control("create-rules", true)} rows={4} maxLength={MAX_RULES} value={rules} onChange={(e) => setRules(e.target.value)} required />
                        </Field>
                        <div className="row2 create-pair">
                            <Field name="create-a" label="Outcome A" error={error("create-a")}>
                                <input {...control("create-a")} value={labelA} maxLength={MAX_LABEL} onChange={(e) => setLabelA(e.target.value)} required />
                            </Field>
                            <Field name="create-b" label="Outcome B" error={error("create-b")}>
                                <input {...control("create-b")} value={labelB} maxLength={MAX_LABEL} onChange={(e) => setLabelB(e.target.value)} required />
                            </Field>
                        </div>
                        <Field name="create-category" label="Category (optional)">
                            <input id="create-category" list="create-categories" value={category} maxLength={MAX_LABEL} onChange={(e) => setCategory(e.target.value)} />
                            <datalist id="create-categories">{CATEGORIES.map((c) => <option key={c} value={c} />)}</datalist>
                        </Field>
                    </Panel>
                    <Panel title="Schedule" className="create-section">
                        <div className="row2 create-pair create-timing">
                            <Field name="create-close" label="Close time (local)" error={error("create-close")} help="Trading ends and the oracle can resolve.">
                                <input {...control("create-close", true)} type="datetime-local" value={closeAt} onChange={(e) => setCloseAt(e.target.value)} required />
                            </Field>
                            <Field name="create-timeout" label="Timeout (local)" error={error("create-timeout")} help={timeoutText === null
                                ? `Defaults to ${DEFAULT_TIMEOUT_DAYS} days after close.`
                                : <button type="button" className="linklike" onClick={() => setTimeoutText(null)}>Reset to {DEFAULT_TIMEOUT_DAYS} days after close</button>}>
                                <input {...control("create-timeout", true)} type="datetime-local" value={timeoutAt} onChange={(e) => setTimeoutText(e.target.value)} required />
                            </Field>
                        </div>
                        <p className="create-caption">If the oracle never resolves, anyone can trigger the fallback after the timeout. Each share then pays {sats(unit / 2n)}.</p>
                    </Panel>
                    <Panel title="Resolution" className="create-section">
                        <fieldset className="create-oracle">
                            <legend>Who decides the outcome?</legend>
                            <label className="radio">
                                <input type="radio" name="oracle-mode" checked={mode === "self"} onChange={() => setMode("self")} />
                                <span><strong>Use my wallet key</strong><small>Resolve from this wallet after trading closes.</small></span>
                            </label>
                            <label className="radio">
                                <input type="radio" name="oracle-mode" checked={mode === "paste"} onChange={() => setMode("paste")} />
                                <span><strong>Use another public key</strong><small>The person or service that controls it decides.</small></span>
                            </label>
                        </fieldset>
                        {mode === "paste" && <Field name="create-oracle" label="Oracle public key" error={error("create-oracle")}>
                            <input {...control("create-oracle")} className="mono" autoComplete="off" spellCheck={false} value={pasted} onChange={(e) => setPasted(e.target.value)} required />
                        </Field>}
                    </Panel>
                </div>
                <aside className="create-side stack" aria-label="Market preview and funding">
                    <Preview question={question.trim()} category={category.trim()} outcomes={[a, b]} close={closeUnix} timeout={timeoutUnix} self={mode === "self"} />
                    <Panel title="Fund your market" className="create-cost ticket">
                        <dl className="create-cost-lines">
                            <dt>One pair of shares</dt><dd>{sats(unit)}</dd>
                            <dt>Vault reserve</dt><dd>{sats(VAULT_BASE_SATS)}</dd>
                            <dt>Total locked</dt><dd>{sats(lock)}</dd>
                        </dl>
                        <p className="create-caption">You keep one share of each outcome. The pair pays {sats(unit)} in total, and the reserve stays locked.</p>
                        <details className="create-balance">
                            <summary>Balance and capacity</summary>
                            <dl className="create-cost-lines">
                                <dt>Minimum balance</dt><dd>{sats(required)}</dd>
                                <dt>Minimum change kept</dt><dd>{sats(CARRIER_SATS)}</dd>
                                <dt>Market capacity</dt><dd>{n(MAX_SETS)} pairs</dd>
                            </dl>
                        </details>
                        <p className="create-caption">Your wallet signs two transactions. The market opens after both are accepted and the server publishes it.</p>
                        {!balanceReady && (
                            <div className="create-balance-notice" role="status">
                                <p>{holdingsError ? "Wallet balance unavailable." : holdings
                                    ? `You need ${sats(required - holdings.plainSats)} more to fund the vault and keep change.`
                                    : "Checking wallet balance…"}</p>
                                <div className="row-actions">
                                    {holdings && !holdingsError && (
                                        <a className="linklike" href="/wallet" target="_blank" rel="noopener noreferrer">
                                            Fund wallet<span className="sr-only"> (opens in a new tab)</span>
                                        </a>
                                    )}
                                    {(holdingsError || holdings) && <button type="button" className="linklike" onClick={() => void refreshHoldings()}>Refresh balance</button>}
                                </div>
                            </div>
                        )}
                        <ActionStatus s={action} />
                        <button type="submit" className="btn primary wide" disabled={!balanceReady || action.busy}>Create market and fund vault ({sats(lock)})</button>
                    </Panel>
                </aside>
            </form>
        </>
    );
}
