export const ORDER_EXPIRIES = [
    ["close", "At market close"],
    ["3600", "1 hour"],
    ["86400", "1 day"],
    ["604800", "7 days"],
    ["none", "About 5 years"],
    ["custom", "Custom"],
] as const;

const MAX_DATE_SECONDS = 8_640_000_000_000;

function localTime(value: string): number {
    const parts = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?$/.exec(value);
    if (!parts) return NaN;
    const date = new Date(value);
    const [, year, month, day, hour, minute, second = "0"] = parts;
    if (date.getFullYear() !== Number(year) || date.getMonth() + 1 !== Number(month) || date.getDate() !== Number(day)
        || date.getHours() !== Number(hour) || date.getMinutes() !== Number(minute) || date.getSeconds() !== Number(second)) return NaN;
    return date.getTime();
}

export function orderExpiry(choice: string, closeAtUnix: string, custom: string, nowMs: number): {
    expiresAt: bigint; afterClose: boolean; error?: string;
} {
    const fail = (error: string) => ({ expiresAt: 0n, afterClose: false, error });
    const close = Number(closeAtUnix);
    if (!/^\d+$/.test(closeAtUnix) || close <= 0 || close > MAX_DATE_SECONDS) return fail("The market's closing time is unavailable.");
    if (!Number.isFinite(nowMs)) return fail("The current time is unavailable.");
    if (nowMs >= close * 1000) return fail("This market has closed.");

    const now = Math.floor(nowMs / 1000);
    let expiry: number;
    switch (choice) {
        case "close":
            expiry = close;
            break;
        case "3600":
        case "86400":
        case "604800":
            expiry = now + Number(choice);
            break;
        case "none":
            expiry = now + 5 * 365 * 86400;
            break;
        case "custom":
            expiry = Math.floor(localTime(custom) / 1000);
            if (!Number.isFinite(expiry)) return fail("Choose a valid local date and time.");
            if (expiry * 1000 < nowMs + 60_000) return fail("Pick an expiry at least a minute ahead.");
            break;
        default:
            return fail("Choose an expiry for your order.");
    }
    if (expiry <= 0 || expiry > MAX_DATE_SECONDS) return fail("The order expiry is unavailable.");
    return { expiresAt: BigInt(expiry), afterClose: expiry > close };
}
