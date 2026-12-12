import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ConfigJson } from "../shared/api.js";
import { api, startLive, useLive, useLiveState } from "./api.js";
import { connectChain, openSession, readHoldings, type Chain, type Holdings, type Session } from "./chain.js";
import { AppCtx, useApp, type AppState } from "./ctx.js";
import { errMsg, n, short } from "./format.js";
import { hasKeystore, isOpenKeystore, unlockKeystore } from "./keystore.js";
import { retrySignedResults } from "./resolution.js";
import { Demo } from "./pages/Demo.js";
import { CreatePage } from "./pages/Create.js";
import { MarketPage } from "./pages/Market.js";
import { Markets } from "./pages/Markets.js";
import { Operator } from "./pages/Operator.js";
import { Portfolio } from "./pages/Portfolio.js";
import { ProofsPage } from "./pages/Proofs.js";
import { WalletPage } from "./pages/Wallet.js";
import { ErrorBox, Link, Loading, Logo, navigate, usePath, useSearch } from "./ui.js";

export function App() {
    const [config, setConfig] = useState<ConfigJson | null>(null);
    const [error, setError] = useState<unknown>(null);
    const boot = useCallback(() => {
        setError(null);
        api<ConfigJson>("/api/config").then(setConfig, setError);
    }, []);
    useEffect(() => {
        boot();
        startLive();
    }, [boot]);
    useLive((change) => {
        if (change === "all" && !config) boot();
    });
    if (!config) {
        return (
            <div className="boot">
                <p className="brand-line"><Logo /> Arkade Prediction Markets</p>
                {error ? <ErrorBox error={error} onRetry={boot} /> : <Loading what="deployment config" />}
            </div>
        );
    }
    return <Shell config={config} />;
}

function Shell({ config }: { config: ConfigJson }) {
    const [chain, setChain] = useState<Chain | null>(null);
    const [chainError, setChainError] = useState<string | null>(null);
    const reconnect = useCallback(() => {
        setChainError(null);
        connectChain(config).then(setChain, (e) => setChainError(errMsg(e)));
    }, [config]);
    useEffect(reconnect, [reconnect]);

    const [session, setSession] = useState<Session | null>(null);
    const [holdings, setHoldings] = useState<Holdings | null>(null);
    const [holdingsError, setHoldingsError] = useState<string | null>(null);
    const holdingsRequest = useRef(0);
    const currentSession = useRef(session);
    const refreshHoldings = useCallback(async () => {
        if (!session || session !== currentSession.current) return;
        const request = ++holdingsRequest.current;
        try {
            const snapshot = await readHoldings(session);
            if (request !== holdingsRequest.current) return;
            setHoldings(snapshot);
            setHoldingsError(null);
        } catch (e) {
            if (request === holdingsRequest.current) setHoldingsError(errMsg(e));
        }
    }, [session]);
    useEffect(() => {
        currentSession.current = session;
        setHoldings(null);
        setHoldingsError(null);
        if (!session) return;
        void refreshHoldings();
        const t = setInterval(() => void refreshHoldings(), 15_000);
        return () => {
            currentSession.current = null;
            holdingsRequest.current++;
            clearInterval(t);
        };
    }, [session, refreshHoldings]);
    // A wallet saved without a passphrase opens on load; Lock still closes it until the next load.
    const [autoOpened, setAutoOpened] = useState(false);
    const [openingWallet, setOpeningWallet] = useState(false);
    const [walletError, setWalletError] = useState<string | null>(null);
    useEffect(() => {
        if (!chain || autoOpened || !isOpenKeystore()) return;
        setAutoOpened(true);
        setOpeningWallet(true);
        unlockKeystore("").then((ks) => openSession(chain, config, ks)).then(setSession, (e) => setWalletError(errMsg(e))).finally(() => setOpeningWallet(false));
    }, [chain, config, autoOpened]);
    const lock = useCallback(async () => {
        setAutoOpened(true);
        setSession(null);
        await session?.wallet.dispose();
    }, [session]);

    useEffect(() => {
        if (!chain || !session) return;
        const retry = () => void retrySignedResults(chain, session, config);
        retry();
        const timer = setInterval(retry, 20_000);
        window.addEventListener("online", retry);
        return () => {
            clearInterval(timer);
            window.removeEventListener("online", retry);
        };
    }, [config, chain, session]);

    const app = useMemo<AppState>(
        () => ({ config, chain, chainError, openingWallet, reconnect, session, setSession, lock, holdings, holdingsError, refreshHoldings }),
        [config, chain, chainError, openingWallet, reconnect, session, lock, holdings, holdingsError, refreshHoldings],
    );
    const path = usePath();
    const demo = !config.admin && config.network === "regtest" && config.devFaucet && !!config.demoOracleKey;
    const search = useSearch();
    const screen = demo && path === "/" && !search ? "/demo" : path;
    const main = useRef<HTMLElement>(null);
    const previous = useRef(screen);
    useEffect(() => {
        const label = screen === "/demo" && demo ? "Arkade Sprint" : screen === "/operator" && config.admin ? "Operator"
            : screen === "/markets" ? "Markets" : screen.startsWith("/markets/") ? "Market"
            : NAV.find(([to]) => to === screen)?.[1] ?? "Page unavailable";
        document.title = label + " · Arkade Prediction Markets";
        if (previous.current !== screen) main.current?.focus({ preventScroll: true });
        previous.current = screen;
    }, [screen, demo, config.admin]);
    // The admin domain opens on the console; the public one has no console at all.
    useEffect(() => void (config.admin && location.pathname === "/" && navigate("/operator")), [config.admin]);
    return (
        <AppCtx.Provider value={app}>
            {config.testNetwork && (
                <div className="banner test" role="note">
                    <strong>Test network ({config.network}).</strong> Coins here have no value. Never send real bitcoin to these addresses.
                </div>
            )}
            {chainError && (
                <div className="banner danger" role="alert">
                    Arkade service unreachable: {chainError}. Browsing works; wallet and trading are disabled.{" "}
                    <button type="button" className="btn small" onClick={reconnect}>Retry</button>
                </div>
            )}
            {walletError && !session && (
                <div className="banner danger" role="alert">
                    Couldn’t open the saved wallet. <Link to="/wallet">Open wallet</Link> to try again.
                    <button className="btn small" type="button" onClick={() => setWalletError(null)}>Dismiss</button>
                </div>
            )}
            <Header path={screen} admin={config.admin} demo={demo} />
            <main ref={main} tabIndex={-1} className="page">{demo && screen === "/demo" ? <Demo /> : route(screen, config.admin)}</main>
            <footer className="foot">
                <Logo />
                <span>Network {config.network}</span>
                <span>Deployment <span className="mono">{short(config.deploymentId)}</span></span>
                <span>1 winning share pays {n(config.unitSats)} sats</span>
            </footer>
        </AppCtx.Provider>
    );
}

function route(path: string, admin: boolean) {
    if (path === "/" || path === "/markets") return <Markets />;
    const m = /^\/markets\/([0-9a-f]{32})$/.exec(path);
    if (m) return <MarketPage key={m[1]} id={decodeURIComponent(m[1]!)} />;
    if (path === "/portfolio") return <Portfolio />;
    if (path === "/create") return <CreatePage />;
    if (path === "/wallet") return <WalletPage />;
    if (path === "/proofs") return <ProofsPage />;
    if (admin && path === "/operator") return <Operator />;
    return <p className="state">No page at {path}. <Link to="/markets">Back to markets</Link></p>;
}

const NAV = [["/", "Markets"], ["/portfolio", "Portfolio"], ["/create", "Create"], ["/wallet", "Wallet"], ["/proofs", "Proofs"]] as const;

function Header({ path, admin, demo }: { path: string; admin: boolean; demo: boolean }) {
    const { session, holdings, openingWallet } = useApp();
    const live = useLiveState();
    const active = (to: string) => (to === "/" ? path === "/" || path.startsWith("/markets") : path === to);
    const wallet = session ? (holdings ? `${n(holdings.balance.available)} sats` : "Wallet…") : hasKeystore() ? (openingWallet ? "Opening…" : "Locked") : "Set up wallet";
    return (
        <header className="topbar">
            <Link to="/" className="brand"><Logo /><span className="brand-name">Arkade <b>Prediction Markets</b></span></Link>
            <nav aria-label="Main">
                {demo && <Link to="/demo" current={path === "/demo"}>Demo</Link>}
                {[...NAV, ...(admin ? [["/operator", "Operator"] as const] : [])].map(([to, label]) => <Link key={to} to={demo && to === "/" ? "/markets" : to} current={active(to)}>{label}</Link>)}
            </nav>
            <div className="top-right">
                <span className={`live ${live}`} role="status">{live === "live" ? "Live" : live === "down" ? "Reconnecting" : "Connecting"}</span>
                <Link to="/wallet" className="chip" current={path === "/wallet"}>{wallet}</Link>
            </div>
        </header>
    );
}
