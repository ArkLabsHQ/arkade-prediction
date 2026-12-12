export function demoDefinition(closeAt: number) {
    const close = Math.floor(closeAt / 1000);
    return {
        question: "Who wins the Arkade sprint?",
        rules: "A simulated race on regtest. The final hexadecimal digit of the vault funding transaction picks Comet if even or Volt if odd. The result is knowable in advance. The development oracle signs it after close.",
        outcomes: ["Comet", "Volt"] as [string, string],
        category: "Demo",
        closeAtUnix: String(close),
        timeoutAtUnix: String(close + 300),
    };
}

export function demoOutcome(txid: string) {
    if (!/^[0-9a-f]{64}$/.test(txid)) throw new Error("Missing race transaction");
    return parseInt(txid.slice(-1), 16) % 2 === 0 ? "yes" : "no";
}
