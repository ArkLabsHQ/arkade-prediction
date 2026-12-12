import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addLog, readLog, updateLog, type LogEntry } from "../../../src/web/txlog.js";

const script = "5120" + "ab".repeat(32);
const key = "apm.log." + script;
const entry = { kind: "post", label: "Ask", marketId: null, status: "signing" } as const;
const other: LogEntry = { ...entry, id: "other-tab", at: "2030-01-01T00:00:00Z" };

let storage: Map<string, string>;
let setItem: (key: string, value: string) => void;

beforeEach(() => {
    storage = new Map();
    setItem = (key, value) => { storage.set(key, value); };
    vi.stubGlobal("localStorage", {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => setItem(key, value),
    });
});

afterEach(() => vi.unstubAllGlobals());

describe("wallet activity", () => {
    it("reuses the same snapshot until storage changes and then reads the other tab's entries", () => {
        const id = addLog(script, entry);
        const first = readLog(script);
        expect(readLog(script)).toBe(first);
        storage.set(key, JSON.stringify([other, ...first]));
        const current = readLog(script);
        expect(current.map(e => e.id)).toEqual([other.id, id]);
        expect(readLog(script)).toBe(current);
        updateLog(script, id, { status: "submitting", autoList: true });
        expect(readLog(script)).toEqual([other, expect.objectContaining({ id, status: "submitting", autoList: true })]);
    });

    it("does not revive a cleared entry from a stale cache", () => {
        const id = addLog(script, entry);
        storage.delete(key);
        expect(() => updateLog(script, id, { status: "submitting" })).toThrow("Wallet activity entry is missing");
        expect(readLog(script)).toEqual([]);
        expect(storage.has(key)).toBe(false);
    });

    it("keeps the previous snapshot when storage rejects a write", () => {
        const id = addLog(script, entry);
        const previous = readLog(script);
        setItem = () => { throw new DOMException("Test quota", "QuotaExceededError"); };
        expect(() => updateLog(script, id, { status: "submitting" })).toThrow("Test quota");
        expect(() => addLog(script, entry)).toThrow("Test quota");
        expect(readLog(script)).toBe(previous);
        expect(JSON.parse(storage.get(key)!)).toEqual(previous);
    });
});
