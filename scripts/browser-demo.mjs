import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "@playwright/test";

const base = new URL(process.env.APM_URL ?? "http://127.0.0.1:41900");
assert(["localhost", "127.0.0.1"].includes(base.hostname));
const config = await fetch(new URL("/api/config", base)).then(r => r.json());
assert.equal(config.network, "regtest");
assert(config.devFaucet && config.demoOracleKey);
const out = process.env.APM_CAPTURE_DIR ?? ".tmp/sprint";
await mkdir(out, { recursive: true });
const browser = await chromium.launch();
const context = await browser.newContext({
    viewport: { width: 1440, height: 940 },
    ...(process.env.APM_RECORD === "1" ? { recordVideo: { dir: out, size: { width: 1440, height: 940 } } } : {}),
});
const errors = [];
let page = await context.newPage();
const observe = () => {
    page.on("pageerror", e => errors.push(e.message));
    page.on("response", r => {
        if (r.url().includes("/api/") && r.status() >= 400) console.warn(r.status(), new URL(r.url()).pathname);
    });
};
observe();
const shot = async name => {
    await page.evaluate(() => document.fonts.ready);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "Horizontal overflow");
    await page.screenshot({ path: join(out, name + ".png"), fullPage: true });
};
const demo = new URL("/demo", base).href;
try {
    await page.goto(demo);
    await page.getByRole("button", { name: /Back Comet/ }).waitFor();
    await shot("sprint-start");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole("button", { name: "Volt", exact: true }).click();
    await page.getByRole("button", { name: /Back Volt/ }).waitFor();
    await shot("sprint-mobile");
    assert(await page.locator(".topbar nav").evaluate(e => e.scrollWidth <= e.clientWidth), "Navigation cut off");
    await page.setViewportSize({ width: 1440, height: 940 });
    await page.getByRole("button", { name: /Back Volt/ }).click();
    await page.locator(".sprint-scene.moving, .sprint-error").first().waitFor({ timeout: 100_000 });
    assert.equal(await page.locator(".sprint-error").count(), 0, await page.locator(".sprint").innerText());
    const read = () => page.evaluate(() => JSON.parse(localStorage.getItem(Object.keys(localStorage).find(k => k.startsWith("apm.race.")))));
    const trade = await read();
    console.log("Matched", trade.id, trade.tradeTxid);
    await page.getByRole("button", { name: "Pause animation" }).click();
    const car = page.locator(".racer").first();
    const stopped = await car.evaluate(e => e.style.transform);
    await page.waitForTimeout(1400);
    assert.equal(await car.evaluate(e => e.style.transform), stopped);
    await page.getByRole("button", { name: "Play animation" }).click();
    await page.waitForTimeout(3200);
    const health = await fetch(new URL("/api/health/ready", base)).then(r => r.json());
    if (health.components.executor) assert(health.components.executor.ok, JSON.stringify(health.components.executor));
    console.log("Executor", health.components.executor);
    await shot("sprint-running");
    await page.close();
    let renewal;
    if (process.argv.includes("--renew")) {
        const { renewDemoBox } = await import("./renew-demo-box.ts");
        renewal = await renewDemoBox(base, config, trade);
        assert.match(renewal, /^[0-9a-f]{64}$/);
        console.log("Renewed offline", renewal);
    }
    page = await context.newPage();
    observe();
    await page.goto(demo);
    await page.getByText("Your pick", { exact: false }).first().waitFor();
    assert.equal((await read()).tradeTxid, trade.tradeTxid);
    await page.emulateMedia({ reducedMotion: "reduce" });
    assert.equal(await page.locator(".racer").first().evaluate(e => getComputedStyle(e).transitionDuration), "0s");
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.getByTestId("net-result").waitFor({ timeout: 155_000 });
    const market = await fetch(new URL("/api/markets/" + trade.id, base)).then(r => r.json());
    assert.equal(market.vault.phase, "resolved");
    const winner = parseInt(trade.vaultTxid.slice(-1), 16) % 2 ? "no" : "yes";
    assert.equal(market.vault.outcome, winner);
    const payout = trade.pick === winner ? Number(config.unitSats) : 0;
    assert.equal(await page.getByTestId("net-result").innerText(), (payout > 500 ? "+" : "") + (payout - 500) + " sats");
    await page.waitForTimeout(1300);
    await shot("sprint-result");
    await page.getByText(/How the race works/).click();
    const receipts = await page.locator(".sprint-details code").allTextContents();
    assert.deepEqual(receipts.slice(0, 4), [trade.genesisTxid, trade.vaultTxid, trade.offerTxid, trade.tradeTxid]);
    assert.match(receipts.at(-1), /^[0-9a-f]{64}$/);
    if (renewal) {
        assert(receipts.slice(4, -1).includes(renewal));
        await shot("sprint-renewal");
    } else assert(receipts.length >= 5);
    console.log("Confirmed", winner, await page.locator(".sprint-note").innerText());
    await page.getByRole("link", { name: "View this market" }).click();
    await page.getByText("Who wins the Arkade sprint?", { exact: true }).first().waitFor();
    assert.equal(await page.locator(".market-stages [aria-current=step]").innerText(), "Payouts");
    await page.getByRole("link", { name: "View my receipt" }).waitFor();
    await page.waitForTimeout(600);
    await shot("sprint-market");
    await page.evaluate(() => {
        const key = Object.keys(localStorage).find(k => k.startsWith("apm.race."));
        const legacy = JSON.parse(localStorage.getItem(key));
        delete legacy.boxVout;
        localStorage.setItem(key, JSON.stringify(legacy));
    });
    await page.getByRole("link", { name: "View my receipt" }).click();
    await page.getByTestId("net-result").waitFor();
    await page.getByText(/How the race works/).click();
    assert.deepEqual(await page.locator(".sprint-details code").allTextContents(), receipts);
    await page.getByRole("button", { name: "New race" }).click();
    await page.getByRole("button", { name: /Back Volt/ }).waitFor();
    await page.getByRole("link", { name: /Browse markets/ }).click();
    await page.waitForURL("**/markets");
    assert.deepEqual(errors, []);
    console.log("Browser demo passed");
} catch (error) {
    if (!page.isClosed()) {
        await shot("sprint-failure").catch(() => {});
        const body = await page.locator("body").innerText({ timeout: 2000 }).catch(() => "");
        console.error(errors, body.slice(0, 1300));
    }
    throw error;
} finally {
    await context.close();
    await browser.close();
}
