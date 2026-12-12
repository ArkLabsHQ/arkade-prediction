import { useEffect, useState } from "react";
import type { ConfigJson, MarketJson } from "../shared/api.js";

export function savedPrefix(config: Pick<ConfigJson, "network" | "deploymentId">) {
    return "apm.saved." + config.network + "." + config.deploymentId + ".";
}

export function savedIds(storage: Pick<Storage, "length" | "key">, prefix: string) {
    const ids = new Set<string>();
    for (let i = 0; i < storage.length; i++) {
        const key = storage.key(i);
        if (!key?.startsWith(prefix)) continue;
        const id = key.slice(prefix.length);
        if (/^[0-9a-f]{32}$/.test(id)) ids.add(id);
    }
    return ids;
}

function read(prefix: string) {
    try {
        return { ids: savedIds(localStorage, prefix), error: "" };
    } catch {
        return { ids: new Set<string>(), error: "Saved markets are unavailable. Check your browser’s storage settings." };
    }
}

export function useSavedMarkets(config: ConfigJson) {
    const prefix = savedPrefix(config);
    const [state, setState] = useState(() => read(prefix));
    useEffect(() => {
        const refresh = () => setState(read(prefix));
        const changed = (event: StorageEvent) => {
            if (event.key === null || event.key.startsWith(prefix)) refresh();
        };
        window.addEventListener("storage", changed);
        window.addEventListener("pageshow", refresh);
        refresh();
        return () => {
            window.removeEventListener("storage", changed);
            window.removeEventListener("pageshow", refresh);
        };
    }, [prefix]);

    function setSaved(id: string, saved: boolean) {
        try {
            // One key per market keeps simultaneous edits in separate tabs independent.
            if (saved) localStorage.setItem(prefix + id, "1");
            else localStorage.removeItem(prefix + id);
            setState(read(prefix));
            return true;
        } catch {
            setState({ ...state, error: "Couldn’t update saved markets. Check your browser’s storage settings and try again." });
            return false;
        }
    }

    return { ...state, setSaved };
}

export function Bookmark() {
    return (
        <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
            <path d="M4 17.5V4l1.5-1.5h9L16 4v13.5L10 14z" />
        </svg>
    );
}

export function SaveMarket({ market, saved, compact, onRemove }: {
    market: MarketJson; saved: ReturnType<typeof useSavedMarkets>; compact?: boolean; onRemove?(): void;
}) {
    const active = saved.ids.has(market.id);
    return (
        <button type="button" className="btn save-market" aria-pressed={active} aria-label={"Save market " + market.question}
            title={active ? "Remove from saved markets" : "Save in this browser"}
            onClick={event => {
                if (saved.setSaved(market.id, !active) && active && event.detail === 0) onRemove?.();
            }}>
            <Bookmark />
            {!compact && (active ? "Saved" : "Save market")}
        </button>
    );
}
