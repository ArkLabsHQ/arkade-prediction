export function walletReturn(value: string | null) {
    if (!value) return null;
    const [path] = value.split("?");
    const label = path === "/create" ? "market creation" : path === "/portfolio" ? "portfolio"
        : path === "/markets" ? "markets" : /^\/markets\/[a-f0-9]{32}$/.test(path ?? "") ? "market" : null;
    return label && !value.includes("#") ? { path: value, label } : null;
}
