import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { ArkAddress, RestIndexerProvider } from "@arkade-os/sdk";
import { hex } from "@scure/base";
import { chromium, expect } from "@playwright/test";

const local = new Set(["127.0.0.1", "localhost"]);
const base = new URL(process.env.APM_URL ?? "http://127.0.0.1:41900");
assert(local.has(base.hostname), "Browser test only runs against loopback");
async function api(path) {
    const read = () => fetch(new URL(path, base), { signal: AbortSignal.timeout(10_000), redirect: "error" });
    const response = await read().catch((error) => {
        if (error.name !== "TimeoutError" && !["UND_ERR_SOCKET", "ECONNRESET"].includes(error.cause?.code)) throw error;
        return read();
    });
    assert(response.ok, `GET ${path}: ${response.status}`);
    return response.json();
}

const config = await api("/api/config");
assert.equal(config.network, "regtest");
assert.equal(config.admin, false);
assert(config.devFaucet && config.autoClaim, "Enable the public regtest faucet and keeper");
const arkServer = new URL(config.arkServerUrl);
assert(local.has(arkServer.hostname), "The Arkade operator must also be on loopback");
const unit = Number(config.unitSats);
const price = Math.max(330, Math.floor(unit / 2));
assert(Number.isSafeInteger(unit) && price < unit, "Winning shares must cover a minimum-size order");
const sats = (value) => `${value.toLocaleString("en-US")} sats`;
const outcome = "Aurora";
const other = "Boreal";
const label = "Heat " + randomBytes(3).readUIntBE(0, 3);
const question = `Will Aurora beat Boreal in ${label}?`;
const withResolution = process.argv.includes("--resolve");
const keeperResult = process.argv.includes("--keeper-result");
const interruptResult = keeperResult || process.argv.includes("--interrupt-result");
assert(!interruptResult || withResolution, "--interrupt-result requires --resolve");
const interruptListing = process.argv.includes("--interrupt-listing");
const lostListingReply = process.argv.includes("--lost-listing-reply");
const returnUnlisted = process.argv.includes("--return-unlisted");
const expireOrder = process.argv.includes("--expire-order");
const cancelBid = process.argv.includes("--cancel-bid");
const enableLater = process.argv.includes("--enable-later");
const resumeCreate = process.argv.includes("--resume-create");
assert([interruptListing, lostListingReply, returnUnlisted, expireOrder, cancelBid, enableLater].filter(Boolean).length <= 1, "Choose one order journey");
assert(!withResolution || !(expireOrder || cancelBid), "A returned order has no buyer payout to resolve");
const browser = await chromium.launch();
const makerContext = await browser.newContext({ viewport: { width: 1440, height: 940 }, timezoneId: "UTC", locale: "en-US" });
const buyerContext = await browser.newContext({ viewport: { width: 390, height: 844 }, timezoneId: "UTC", locale: "en-US" });
const errors = [];
let stage = "start";

const observe = (page) => {
    page.setDefaultTimeout(30_000);
    page.on("pageerror", (error) => errors.push(error.name));
    return page;
};
let maker = observe(await makerContext.newPage());
let buyer = observe(await buyerContext.newPage());
const nav = (page, name) => page.getByRole("navigation", { name: "Main" }).getByRole("link", { name, exact: true });
const panel = (page, name) => page.locator("section.panel").filter({ has: page.getByRole("heading", { name, exact: true }) });
const step = (name) => { stage = name; console.log(name); };
const exactBalance = (page, value) => expect(page.locator("main .balance"))
    .toHaveText(new RegExp(`^${value.toLocaleString("en-US")}(?: sats)?$`), { timeout: 30_000 });

async function fundWallet(page) {
    for (let attempt = 0; attempt < 3; attempt++) {
        const [response] = await Promise.all([
            page.waitForResponse(r => new URL(r.url()).pathname === "/api/dev/faucet" && r.request().method() === "POST"),
            page.getByRole("button", { name: "Get test sats", exact: true }).click(),
        ]);
        if (response.ok()) return response.request().postDataJSON();
        const failure = await response.json().catch(() => ({}));
        if (attempt === 2 || response.status() !== 503 || !/VTXO_NOT_FOUND/i.test(failure.error ?? "")) {
            throw new Error(`The public test faucet returned ${response.status()}: ${failure.error ?? failure.code ?? "request rejected"}`);
        }
        await page.waitForTimeout(10_100);
    }
}

async function makeWallet(page, destination) {
    const setup = page.getByRole("main").getByRole("link", { name: "Set up wallet", exact: true });
    await setup.click();
    const to = new URL(page.url());
    assert.equal(to.pathname, "/wallet");
    assert.equal(to.searchParams.get("returnTo"), destination);
    await page.getByRole("button", { name: "Create a new wallet", exact: true }).click();
    await page.getByRole("heading", { name: "Write down your recovery phrase", exact: true }).waitFor();
    await page.getByRole("button", { name: "Skip backup check", exact: true }).click();
    await page.getByRole("button", { name: "Skip, no passphrase", exact: true }).click();
    await page.getByRole("heading", { name: "Account", exact: true }).waitFor();
    const { address, amountSats } = await fundWallet(page);
    assert.match(address, /^tark1/);
    await exactBalance(page, Number(amountSats));
    const resume = page.locator(".flow-return").getByRole("link", { name: /^Back to / });
    await expect(resume).toHaveAttribute("href", destination);
    await resume.click();
    await expect(page).toHaveURL(new URL(destination, base).href);
    return { address, amount: Number(amountSats), script: hex.encode(ArkAddress.decode(address).pkScript) };
}

async function interruptMakerPost({ url, start, read, forward = false }) {
    let captured;
    await maker.route(url, async route => {
        if (route.request().method() !== "POST") return route.continue();
        const abort = () => route.abort().catch(() => undefined);
        try {
            const value = read(route.request());
            if (forward) {
                const response = await route.fetch({ timeout: 20_000, maxRedirects: 0 });
                assert(response.ok(), "Interrupted POST returned " + response.status());
            }
            captured = { value, abort };
        } catch (error) {
            captured = { error, abort };
        }
    });
    await start();
    await expect.poll(() => !!captured, { timeout: 45_000, intervals: [100, 500] }).toBe(true);
    try {
        if (url.endsWith("/v1/tx/finalize") && !captured.error) {
            assert(await maker.evaluate(txid => {
                const key = Object.keys(localStorage).find(k => k.startsWith("apm.createDraft."));
                const pending = key && JSON.parse(localStorage.getItem(key)).pending;
                return pending?.txid === txid && !!pending.sealed?.ciphertext && !pending.checkpoints;
            }, captured.value), "The wallet sealed the signed checkpoints before finalization");
        }
        await captured.abort();
    } finally {
        await maker.close();
    }
    if (captured.error) throw captured.error;
    maker = observe(await makerContext.newPage());
    return captured.value;
}

async function recoverCreation(makerWallet, create) {
    const createUrl = new URL("/create", base).href;
    const submit = new URL("/v1/tx/submit", arkServer).href;
    const finalize = new URL("/v1/tx/finalize", arkServer).href;
    const publish = new URL("/api/markets", base).href;
    const finalizations = [];
    let submissions = 0;
    let registrations = 0;
    const track = request => {
        if (request.method() !== "POST") return;
        if (request.url() === submit) submissions++;
        if (request.url() === finalize) finalizations.push(request.postDataJSON().arkTxid);
        if (request.url() === publish) registrations++;
    };
    const finalizedId = request => {
        const { arkTxid } = request.postDataJSON();
        assert.match(arkTxid, /^[0-9a-f]{64}$/);
        return arkTxid;
    };
    makerContext.on("request", track);
    try {
        step("Close the creator after share issuance finalizes but before its reply");
        const genesisTxid = await interruptMakerPost({ url: finalize, start: create, read: finalizedId, forward: true });

        step("Reopen the draft and recover issued shares without submitting another transaction");
        await maker.goto(new URL("/portfolio", base).href);
        const savedMarket = panel(maker, "Unfinished market");
        await expect(savedMarket).toContainText(question);
        await savedMarket.getByRole("link", { name: "Continue market setup", exact: true }).click();
        const fund = maker.getByRole("button", { name: "Fund vault and publish", exact: true });
        await expect(fund).toBeEnabled({ timeout: 45_000 });
        assert.equal(submissions, 1);
        assert.equal(registrations, 0);
        const rules = maker.locator(".create-terms");
        await rules.locator("summary").click();
        await expect(rules).toContainText("Aurora wins if it finishes ahead of Boreal");
        await expect(rules.locator("code")).toHaveText(/^[0-9a-f]{64}$/);
        if (process.env.APM_CAPTURE_DIR) {
            const resume = maker.locator(".create-resume");
            try {
                for (const width of [320, 1440]) {
                    await maker.setViewportSize({ width, height: 900 });
                    await resume.scrollIntoViewIfNeeded();
                    assert(await maker.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "Market draft overflow");
                    await resume.screenshot({ path: process.env.APM_CAPTURE_DIR + "/create-recovered-" + width + ".png" });
                }
            } finally {
                await maker.setViewportSize({ width: 1440, height: 940 });
            }
        }

        step("Close the creator while vault finalization is still waiting to be sent");
        const vaultTxid = await interruptMakerPost({ url: finalize, start: () => fund.click(), read: finalizedId });
        assert.notEqual(vaultTxid, genesisTxid);
        assert.equal(submissions, 2);
        assert.equal(registrations, 0);

        step("Recover vault funding and close the creator after publication but before its reply");
        const marketId = await interruptMakerPost({
            url: publish,
            start: () => maker.goto(createUrl),
            read: post => {
                const request = post.postDataJSON();
                assert.match(request.marketId, /^[0-9a-f]{32}$/);
                assert.equal(request.genesisTxid, genesisTxid);
                assert.equal(request.vaultTxid, vaultTxid);
                return request.marketId;
            },
            forward: true,
        });

        step("Reopen the published market without repeating funding or registration");
        await maker.goto(createUrl);
        await expect(maker).toHaveURL(new URL("/markets/" + marketId, base).href, { timeout: 45_000 });
        const published = await api("/api/markets/" + marketId);
        assert.equal(published.genesisTxid, genesisTxid);
        assert.equal(published.vaultTxid, vaultTxid);
        assert.equal(submissions, 2);
        assert.deepEqual(finalizations, [genesisTxid, vaultTxid, vaultTxid]);
        assert.equal(registrations, 1);
        const saved = await maker.evaluate(script => ({
            draftCleared: localStorage.getItem("apm.createDraft." + script) === null,
            entries: JSON.parse(localStorage.getItem("apm.log." + script) ?? "[]")
                .filter(entry => entry.kind === "genesis" || entry.kind === "vault")
                .map(({ kind, marketId, txid, status }) => ({ kind, marketId, txid, status })),
        }), makerWallet.script);
        assert(saved.draftCleared, "The published draft is cleared");
        assert.deepEqual(saved.entries.filter(entry => entry.marketId === marketId), [
            { kind: "vault", marketId, txid: vaultTxid, status: "confirmed" },
            { kind: "genesis", marketId, txid: genesisTxid, status: "confirmed" },
        ]);
    } finally {
        makerContext.off("request", track);
    }
}

async function recoverResult(marketPath, sign) {
    const certificatesUrl = new URL("/api" + marketPath + "/certificates", base).href;
    const submitUrl = new URL("/v1/tx/submit", arkServer).href;
    let submissions = 0;
    const track = request => {
        if (request.method() === "POST" && request.url() === submitUrl) submissions++;
    };
    makerContext.on("request", track);
    try {
        if (keeperResult) {
            step("Interrupt the creator's direct vault submission so the keeper must settle");
            await maker.route(submitUrl, route => route.request().method() === "POST" ? route.abort("connectionreset") : route.continue());
        }
        step("Close the creator before the server receives the signed result");
        const signedBody = await interruptMakerPost({
            url: certificatesUrl,
            start: () => sign.click(),
            read: request => request.postData(),
        });
        assert(signedBody, "The interrupted request carried a certificate");
        const signed = JSON.parse(signedBody);
        assert.equal(signed.outcome, "yes");
        assert.match(signed.signature, /^[0-9a-f]{128}$/);
        assert.match(signed.evidenceDigest, /^[0-9a-f]{64}$/);
        const before = await api("/api" + marketPath);
        assert.equal(before.resolution.certificate, null);
        if (keeperResult) {
            assert.equal(before.vault.phase, "open");
            assert.equal(submissions, 1, "The browser tried direct settlement once");
        }
        const initialSubmissions = submissions;
        assert(initialSubmissions <= 1, "The creator submitted at most one resolve transaction");

        step("Reopen Portfolio and deliver the exact same certificate");
        const portfolio = new URL("/portfolio", base).href;
        const [response] = await Promise.all([
            maker.waitForResponse(r => r.url() === certificatesUrl && r.request().method() === "POST", { timeout: 45_000 }),
            maker.goto(portfolio),
        ]);
        assert.equal(response.request().postData(), signedBody);
        assert(response.ok(), "Recovered certificate POST returned " + response.status());
        assert.equal((await response.json()).accepted, true);
        await expect(maker).toHaveURL(portfolio);
        const accepted = (await api("/api" + marketPath)).resolution.certificate;
        assert(accepted, "The server retained the recovered certificate");
        assert.deepEqual({ ...accepted, issuedAt: signed.issuedAt }, signed);

        step("Review the delivered result without signing again");
        await maker.goto(new URL(marketPath, base).href);
        const result = panel(maker, "Your signed result");
        await expect(result).toContainText(outcome);
        await expect(result).toContainText("Certificate delivered");
        await expect(result).toContainText("The vault recorded this result", { timeout: 60_000 });
        await expect(result.locator(".result-progress li[data-done=true]")).toHaveCount(3);
        await expect(maker.getByRole("button", { name: /^Sign and resolve:/ })).toHaveCount(0);
        if (process.env.APM_CAPTURE_DIR) {
            try {
                for (const width of [320, 1440]) {
                    await maker.setViewportSize({ width, height: 900 });
                    await result.scrollIntoViewIfNeeded();
                    assert(await maker.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "Signed result overflow");
                    await result.screenshot({ path: process.env.APM_CAPTURE_DIR + "/signed-result-" + width + ".png" });
                }
            } finally {
                await maker.setViewportSize({ width: 1440, height: 940 });
            }
        }
        assert.equal(submissions, initialSubmissions, "Certificate recovery did not submit a resolve transaction");
    } finally {
        makerContext.off("request", track);
    }
}

try {
    step("Create and fund the market maker wallet");
    await maker.goto(new URL("/create", base).href);
    const makerWallet = await makeWallet(maker, "/create");

    step("Create a custom market and fund its vault");
    await maker.getByRole("heading", { name: "Create a market", exact: true }).waitFor();
    await maker.getByLabel(/^Question/).fill(question);
    await maker.getByLabel(/^Rules/).fill("Aurora wins if it finishes ahead of Boreal in this regtest match.");
    await maker.getByLabel("Outcome A", { exact: true }).fill(outcome);
    await maker.getByLabel("Outcome B", { exact: true }).fill(other);
    await maker.getByLabel(/^Category/).fill("Sports");
    const close = Math.ceil((Date.now() + 315_000) / 60_000) * 60_000;
    await maker.getByLabel("Close time (local)", { exact: true }).fill(new Date(close).toISOString().slice(0, 16));
    const create = () => maker.getByRole("button", { name: /^Create market and fund vault/ }).click();
    if (resumeCreate) await recoverCreation(makerWallet, create);
    else await create();
    await expect(maker.getByRole("heading", { name: question, exact: true })).toBeVisible({ timeout: 60_000 });
    const marketPath = new URL(maker.url()).pathname;
    const marketId = marketPath.split("/").at(-1);
    assert.match(marketId, /^[0-9a-f]{32}$/);
    const market = await api(`/api${marketPath}`);
    assert.deepEqual(market.outcomes, [outcome, other]);
    assert.equal(market.kind, "custom");
    assert.equal(market.status, "open");
    assert.equal(market.terms.vaultVersion, 3);
    assert.match(market.genesisTxid, /^[0-9a-f]{64}$/);
    assert.match(market.vaultTxid, /^[0-9a-f]{64}$/);

    if (enableLater) {
        step("Review both creator shares together for one deposit");
        const setup = maker.locator(".payout-setup");
        await setup.getByRole("button", { name: "Set up automatic payout", exact: true }).click();
        await expect(setup).toContainText("1 " + outcome + " + 1 " + other);
        await expect(setup.locator(".payout-review dd").first()).toHaveText("330 sats");
        await setup.getByRole("button", { name: "Keep in wallet", exact: true }).click();
    }

    step(cancelBid ? "Post a buy order" : "Post a sell order from the creator's seed share");
    async function prepareOrder() {
        await maker.locator("#custom-price > summary").click();
        await maker.getByRole("radiogroup", { name: "Order side", exact: true }).getByRole("radio", { name: cancelBid ? "Bet" : "Cash out", exact: true }).check();
        await maker.getByRole("radiogroup", { name: "Order outcome", exact: true }).getByRole("radio", { name: outcome }).check();
        await maker.getByLabel(/^Price per share/).fill(String(price));
    }
    await prepareOrder();
    const post = maker.getByRole("button", { name: cancelBid ? /^Post order: bet on 1 /i : /^Post order: cash out 1 /i });
    const ticket = maker.locator("#custom-price");
    const deadline = ticket.getByRole("combobox", { name: "Expires", exact: true });
    const consent = ticket.getByRole("checkbox", { name: /even after the result is known/ });
    await expect(ticket.locator(".order-funds dd")).toHaveText([
        cancelBid ? sats(price) : "1 " + outcome, sats(330), sats(price + (cancelBid ? 330 : 0)),
    ]);
    await expect(deadline).toHaveValue("close");
    await expect(ticket.locator("time")).toHaveAttribute("datetime", new Date(close).toISOString());
    await deadline.selectOption("3600");
    await expect(post).toBeDisabled();
    await consent.check();
    await expect(post).toBeEnabled();
    await deadline.selectOption("none");
    await expect(consent).not.toBeChecked();
    await expect(post).toBeDisabled();
    await deadline.selectOption("close");
    await expect(consent).toHaveCount(0);
    await expect(post).toBeEnabled();
    if (process.env.APM_CAPTURE_DIR) {
        for (const width of [320, 1440]) {
            await maker.setViewportSize({ width, height: 1340 });
            await ticket.evaluate(element => element.scrollIntoView({ block: "center", behavior: "instant" }));
            await expect(deadline).toBeVisible();
            assert(await maker.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "Custom order overflow");
            await ticket.screenshot({ path: process.env.APM_CAPTURE_DIR + "/order-ticket-" + width + ".png" });
        }
    }
    const marketOffers = () => api(`/api${marketPath}/offers`);
    const makerLog = page => page.evaluate(script => JSON.parse(localStorage.getItem("apm.log." + script) ?? "[]"), makerWallet.script);
    let funding;
    const forwarded = [];
    if (returnUnlisted) {
        step("Refuse a listing after funding and return the original deposit and share");
        await maker.route(new URL("/api/offers", base).href, route => route.fulfill({
            status: 409, json: { code: "market-closed", error: "Market closed before listing" },
        }), { times: 1 });
        await post.click();
        await expect(maker.getByRole("alert").filter({ hasText: "Market closed before listing" })).toBeVisible({ timeout: 45_000 });
        await nav(maker, "Portfolio").click();
        const pending = maker.locator("ul.pending li").filter({ hasText: question });
        const cancel = pending.getByRole("button", { name: "Cancel and return deposit", exact: true });
        await expect(cancel).toBeEnabled({ timeout: 20_000 });
        await expect(pending.getByRole("button", { name: "Retry listing" })).toHaveCount(0);
        const original = (await makerLog(maker)).find(e => e.marketId === marketId && e.kind === "post");
        assert(original?.post && original.status === "unregistered");
        for (const width of [320, 1440]) {
            await maker.setViewportSize({ width, height: 900 });
            await expect(cancel).toBeVisible();
            assert(await maker.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "Order recovery overflow");
            if (process.env.APM_CAPTURE_DIR) await pending.screenshot({ path: process.env.APM_CAPTURE_DIR + "/unlisted-" + width + ".png" });
        }
        await cancel.click();
        await expect(maker.getByText("Cancelled · deposit returned", { exact: true })).toBeVisible({ timeout: 45_000 });
        const returned = (await makerLog(maker)).find(e => e.id === original.id);
        assert.equal(returned.status, "cancelled");
        assert.match(returned.returnTxid, /^[0-9a-f]{64}$/);
        assert.equal((await marketOffers()).offers.length, 0);
        const indexer = new RestIndexerProvider(arkServer.href);
        const { vtxos } = await indexer.getVtxos({ outpoints: [original.txid, returned.returnTxid].map(txid => ({ txid, vout: 0 })) });
        const deposit = vtxos.find(v => v.txid === original.txid && v.vout === 0);
        const credit = vtxos.find(v => v.txid === returned.returnTxid && v.vout === 0);
        assert.equal(deposit.arkTxId, returned.returnTxid);
        assert.equal(credit.script, makerWallet.script);
        assert.equal(credit.value, deposit.value);
        assert.deepEqual(credit.assets, [{ assetId: market.terms.assets.yes, amount: 1n }]);
        step("Place a new order with the returned share");
        await maker.goto(new URL(marketPath, base).href);
        await prepareOrder();
    }
    if (interruptListing || lostListingReply) {
        const original = maker;
        let held;
        const listingUrl = new URL("/api/offers", base).href;
        await original.route(listingUrl, async route => {
            if (route.request().method() !== "POST") return route.continue();
            const request = route.request().postDataJSON();
            try {
                const log = await makerLog(original);
                const entries = log.filter(entry => entry.kind === "post" && entry.marketId === marketId);
                assert.equal(entries.length, 1);
                assert.equal(entries[0].txid, request.fundingTxid);
                assert.deepEqual(entries[0].post, request);
                if (lostListingReply) {
                    const response = await route.fetch({ timeout: 15_000 });
                    forwarded.push(request);
                    assert(response.ok(), "Original registration returned " + response.status());
                }
                await route.abort("connectionreset");
                held = { request };
            } catch (error) {
                held = { error };
                await route.abort().catch(() => undefined);
            }
        });
        step(interruptListing ? "Close the maker while listing is interrupted" : "Close the maker after the server lists the order but before its reply");
        await post.click();
        await expect.poll(() => !!held, { timeout: 45_000, intervals: [100] }).toBe(true);
        if (held.error) throw held.error;
        funding = held.request;
        await maker.close();
        const expectedId = funding.fundingTxid + ":0";
        assert.deepEqual((await marketOffers()).offers.map(row => row.id), lostListingReply ? [expectedId] : []);
        maker = observe(await makerContext.newPage());
        maker.on("request", req => {
            if (req.method() === "POST" && req.url() === listingUrl) forwarded.push(req.postDataJSON());
        });
        step("Reopen Portfolio and recover the same order automatically");
        await maker.goto(new URL("/portfolio", base).href);
        const open = panel(maker, "Open orders").getByRole("row")
            .filter({ has: maker.getByRole("link", { name: question, exact: true }) });
        await expect(open).toHaveCount(1, { timeout: 45_000 });
        await expect(open).toContainText("Cash out " + outcome);
        await expect(maker.getByText("No pending actions in this browser.", { exact: true })).toBeVisible({ timeout: 45_000 });
        const indexedOffers = (await marketOffers()).offers;
        assert.deepEqual(indexedOffers.map(row => row.id), [expectedId]);
        assert.deepEqual(indexedOffers[0].terms, funding.terms);
        const indexer = new RestIndexerProvider(arkServer.href);
        const { vtxos } = await indexer.getVtxos({ scripts: [indexedOffers[0].script] });
        assert.deepEqual(vtxos.map(coin => coin.txid + ":" + coin.vout), [expectedId]);
        const entries = (await makerLog(maker)).filter(entry => entry.kind === "post" && entry.marketId === marketId);
        assert.deepEqual(entries.map(entry => [entry.txid, entry.status]), [[funding.fundingTxid, "confirmed"]]);
        assert.deepEqual(forwarded, [funding]);
    } else {
        await post.click();
        await expect(maker.getByText(cancelBid ? /^Order posted: bet on 1 Aurora/i : /^Order posted: cash out 1 Aurora/i)).toBeVisible({ timeout: 45_000 });
    }
    const { offers: [offer] } = await api(`/api${marketPath}/offers?status=open`);
    assert(offer && offer.terms.side === (cancelBid ? "buy" : "sell"));
    assert.equal(offer.terms.makerScript, makerWallet.script);
    assert.equal(offer.terms.assetId, market.terms.assets.yes);
    assert.equal(offer.terms.priceSats, String(price));
    assert.equal(offer.terms.expiresAtUnix, market.terms.closeAtUnix, "Default orders expire at market close");

    if (expireOrder || cancelBid) await checkReturn({ close, offer, marketOffers, makerWallet });
    else await tradeAndResolve({ close, market, marketPath, marketId, offer, makerWallet, funding, forwarded });

    assert.deepEqual(errors, [], "Unhandled page errors");
    console.log(`Market browser journey passed (${marketId})`);
} catch (error) {
    console.error(`Market browser journey failed during: ${stage}`);
    throw error;
} finally {
    await browser.close();
}

async function checkReturn({ close, offer, marketOffers, makerWallet }) {
    const indexer = new RestIndexerProvider(arkServer.href);
    const original = { txid: offer.coin.txid, vout: offer.coin.vout };
    const exactOutput = async (outpoint) => {
        const { vtxos } = await indexer.getVtxos({ outpoints: [outpoint] });
        return vtxos.find(v => v.txid === outpoint.txid && v.vout === outpoint.vout);
    };
    const deposit = await exactOutput(original);
    assert(deposit && !deposit.isSpent, "An indexed, unspent offer deposit is required");
    assert.equal(deposit.script, offer.script);
    assert.equal(deposit.value, 330 + (cancelBid ? price : 0));
    assert.deepEqual(deposit.assets ?? [], cancelBid ? [] : [{ assetId: offer.terms.assetId, amount: 1n }]);
    if (cancelBid) {
        step("Cancel the buy order before expiry");
        await nav(maker, "Portfolio").click();
        await panel(maker, "Open orders").getByRole("button", { name: "Cancel", exact: true }).click();
    } else {
        assert(close > Date.now(), "The maker must go offline before the order expires");
        step("Close both tabs and wait for the unused order to expire");
        await Promise.all([maker.close(), buyer.close()]);
    }
    await expect.poll(async () => (await marketOffers()).offers.find(o => o.id === offer.id)?.status, {
        timeout: cancelBid ? 45_000 : close - Date.now() + 90_000, intervals: [1000, 2500],
    }).toBe(cancelBid ? "cancelled" : "settled");

    step("Verify the return to the maker with the indexer");
    const spent = await exactOutput(original);
    assert(spent?.isSpent && spent.arkTxId, "The original order deposit was spent by the return");
    const credit = await exactOutput({ txid: spent.arkTxId, vout: 0 });
    assert(credit, "The indexer records the return transaction's output");
    assert.equal(credit.script, makerWallet.script);
    assert.equal(credit.value, deposit.value);
    assert.deepEqual(credit.assets, deposit.assets);

    step("Check the returned order in Portfolio");
    if (expireOrder) {
        maker = observe(await makerContext.newPage());
        await maker.goto(new URL("/portfolio", base).href);
        await maker.evaluate(script => localStorage.removeItem("apm.log." + script), makerWallet.script);
        await maker.reload();
    }
    const returned = panel(maker, "Returned orders").getByRole("row")
        .filter({ has: maker.getByRole("link", { name: question, exact: true }) });
    await expect(returned).toHaveCount(1, { timeout: 45_000 });
    await expect(returned).toContainText(cancelBid ? "Cancelled" : "Expired");
    await expect(returned).toContainText((cancelBid ? "Bet on " : "Cash out ") + outcome);
    const verify = returned.getByRole("button", { name: "Verify return", exact: true });
    if (cancelBid) {
        const proofRequest = url => url.origin === arkServer.origin && url.pathname === "/v1/indexer/virtualTxs"
            && url.search.includes(spent.arkTxId);
        await maker.route(proofRequest, route => route.abort("connectionreset"));
        await verify.click();
        await expect(returned.getByRole("alert")).toContainText("Could not verify", { timeout: 20_000 });
        await expect(returned.getByRole("status")).toHaveCount(0);
        await maker.unroute(proofRequest);
        await returned.getByRole("button", { name: "Retry verification", exact: true }).click();
    } else await verify.click();
    const receipt = returned.getByRole("status");
    await expect(receipt).toContainText("Return verified", { timeout: 30_000 });
    await expect(receipt.locator("strong")).toHaveText(sats(deposit.value) + (cancelBid ? "" : " + 1 " + outcome));
    await expect(receipt.locator(".mono")).toHaveAttribute("title", spent.arkTxId);
    for (const width of [320, 1440]) {
        await maker.setViewportSize({ width, height: 900 });
        await expect(returned).toBeVisible();
        assert(await maker.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "Returned order overflow");
        if (process.env.APM_CAPTURE_DIR) {
            await returned.evaluate(element => element.scrollIntoView({ block: "center", behavior: "instant" }));
            await returned.screenshot({ path: process.env.APM_CAPTURE_DIR + (cancelBid ? "/returned-bid-" : "/returned-order-") + width + ".png" });
        }
    }
}

async function enablePayout(expectKept) {
    const setup = buyer.locator(".payout-setup");
    const start = setup.getByRole("button", { name: "Set up automatic payout", exact: true });
    const confirm = setup.getByRole("button", { name: "Enable automatic payout", exact: true });
    await start.click();
    await expect(setup).toContainText("1 " + outcome);
    await expect(setup).toContainText(/330 sats/i);
    await expect(setup).toContainText(/refundable|comes back|returns/i);
    await expect(setup).toContainText("Uses the 330 sats already reserved");
    await expect(setup.locator(".payout-review dd").first()).toHaveText("330 sats");
    if (expectKept) {
        if (process.env.APM_CAPTURE_DIR) {
            for (const width of [320, 1440]) {
                await buyer.setViewportSize({ width, height: 900 });
                await setup.evaluate(element => element.scrollIntoView({ block: "center", behavior: "instant" }));
                await expect(confirm).toBeVisible();
                assert(await buyer.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "Payout setup overflow");
                await setup.screenshot({ path: process.env.APM_CAPTURE_DIR + "/payout-setup-" + width + ".png" });
            }
            await buyer.setViewportSize({ width: 390, height: 844 });
        }
        await setup.getByRole("button", { name: "Keep in wallet", exact: true }).click();
        await expect(confirm).toHaveCount(0);
        await expectKept();
        await start.click();
        const register = new URL("/api/boxes", base).href;
        await buyer.route(register, async route => {
            const response = await route.fetch();
            assert(response.ok());
            await route.fulfill({ response, json: { ...await response.json(), script: "5120" + "11".repeat(32) } });
        }, { times: 1 });
        await confirm.click();
        await expect(setup.getByRole("alert")).toContainText("does not match your wallet");
        await expectKept();
    }
    await confirm.click();
}

async function setupPayoutLater({ market, marketId, marketPath, buyerWallet }) {
    const directBalance = buyerWallet.amount - price;
    const indexer = new RestIndexerProvider(arkServer.href);
    const getBox = async () => (await api("/api/boxes?ownerScript=" + buyerWallet.script)).boxes.find(b => b.marketId === marketId);
    const walletPosition = async () => {
        const { vtxos } = await indexer.getVtxos({ scripts: [buyerWallet.script], spendableOnly: true });
        return {
            sats: vtxos.reduce((sum, coin) => sum + coin.value, 0),
            shares: vtxos.flatMap(coin => coin.assets ?? []).reduce((total, asset) =>
                asset.assetId === market.terms.assets.yes ? total + asset.amount : total, 0n),
        };
    };
    const expectKept = async () => {
        await exactBalance(buyer, directBalance - 330);
        await expect.poll(walletPosition, { timeout: 30_000 }).toEqual({ sats: directBalance, shares: 1n });
        assert.equal((await getBox())?.coins.length ?? 0, 0);
    };
    const expectTicket = async () => {
        await expect.poll(async () => (await getBox())?.coins.length ?? 0, { timeout: 30_000 }).toBe(1);
        const box = await getBox();
        const [coin] = box.coins;
        const { vtxos } = await indexer.getVtxos({ outpoints: [{ txid: coin.txid, vout: coin.vout }] });
        const ticket = vtxos.find(v => v.txid === coin.txid && v.vout === coin.vout);
        assert(ticket && !ticket.isSpent && !ticket.settledBy && !ticket.isSwept);
        assert.equal(ticket.script, box.script);
        assert.equal(ticket.value, 330);
        assert.deepEqual(ticket.assets, [{ assetId: market.terms.assets.yes, amount: 1n }]);
        await expect.poll(walletPosition, { timeout: 30_000 }).toEqual({ sats: directBalance - 330, shares: 0n });
        return coin;
    };

    step("Review automatic payout in Portfolio, keep the shares, then enable it");
    await expectKept();
    await enablePayout(expectKept);
    const enrolled = await expectTicket();
    await exactBalance(buyer, directBalance - 330);

    step("Withdraw the share and deposit back to the wallet");
    const autoRow = panel(buyer, "Automatic payouts").getByRole("row")
        .filter({ has: buyer.getByRole("link", { name: question, exact: true }) });
    await autoRow.getByRole("button", { name: "Withdraw to cash out", exact: true }).click();
    await expect.poll(async () => (await getBox())?.coins.length, { timeout: 30_000 }).toBe(0);
    await expectKept();

    step("Enable automatic payout again from the market");
    await buyer.goto(new URL(marketPath, base).href);
    await enablePayout();
    const reEnrolled = await expectTicket();
    assert.notDeepEqual([enrolled.txid, enrolled.vout], [reEnrolled.txid, reEnrolled.vout]);
    await expect(buyer.getByText("Automatic payout on", { exact: true })).toBeVisible({ timeout: 30_000 });
    await nav(buyer, "Portfolio").click();
    return enrolled;
}

async function tradeAndResolve({ close, market, marketPath, marketId, offer, makerWallet, funding, forwarded }) {
    step("Find the market and fund an independent buyer on mobile");
    await buyer.goto(new URL("/markets", base).href);
    await buyer.getByRole("searchbox", { name: "Search", exact: true }).fill(label);
    const bookmark = buyer.getByRole("button", { name: "Save market " + question, exact: true });
    await bookmark.click();
    await expect(bookmark).toHaveAttribute("aria-pressed", "true");
    await buyer.getByRole("button", { name: "Saved markets", exact: true }).click();
    const filtered = buyer.url();
    const card = buyer.getByRole("link", { name: question, exact: true });
    await card.click();
    await expect(buyer.getByRole("main")).toBeFocused();
    await buyer.goBack();
    await expect(buyer).toHaveURL(filtered);
    await expect(buyer.getByRole("searchbox", { name: "Search", exact: true })).toHaveValue(label);
    await card.click();
    const buyerWallet = await makeWallet(buyer, marketPath);
    await expect(bookmark).toHaveAttribute("aria-pressed", "true");
    assert.notEqual(buyerWallet.address, makerWallet.address);

    step(enableLater ? "Buy the share without automatic payout" : "Buy the share and verify automatic payout in Portfolio");
    await buyer.getByRole("radiogroup", { name: "Outcome", exact: true }).getByRole("radio", { name: outcome }).check();
    await buyer.getByRole("checkbox", { name: /Get paid automatically/ }).setChecked(!enableLater);
    const bet = buyer.getByRole("button", { name: new RegExp(`^Bet on ${outcome}: 1 share[s]? for`) });
    await expect(bet).toContainText(sats(price));
    await bet.click();
    await expect(buyer.getByText(/^Bet placed: 1 Aurora share/i)).toBeVisible({ timeout: 45_000 });
    await expect(buyer.getByText(enableLater ? "Your shares are in this wallet." : "Payout and deposit return to this wallet after settlement.", {
        exact: true,
    })).toBeVisible();
    const { offers } = await api(`/api${marketPath}/offers`);
    assert.equal(offers.find(row => row.id === offer.id)?.status, "filled");
    await nav(buyer, "Portfolio").click();
    await buyer.getByRole("heading", { name: "Portfolio", exact: true }).waitFor();
    const withdrawn = enableLater ? await setupPayoutLater({ market, marketId, marketPath, buyerWallet }) : undefined;
    const automatic = panel(buyer, "Automatic payouts");
    const row = automatic.getByRole("row").filter({ has: buyer.getByRole("link", { name: question, exact: true }) });
    await expect(row).toContainText(`1 ${outcome}, 0 ${other}`, { timeout: 30_000 });
    await expect(row).toContainText(/waiting for result/i);
    await expect(row.getByRole("button", { name: "Withdraw to cash out", exact: true })).toBeVisible();
    const progress = row.locator(".payout-progress");
    await expect(progress.locator('[aria-current="step"]')).toHaveText("Result");
    await expect(progress).toContainText(sats(330));
    await expect(progress).toContainText(sats(unit + 330));
    await expect(buyer.getByText("No shares in this wallet", { exact: true })).toHaveCount(0);
    await expect(buyer.getByText(/0 sats\s+confirmed manual claims/i)).toHaveCount(0);
    if (process.env.APM_CAPTURE_DIR) {
        try {
            for (const width of [320, 1440]) {
                await buyer.setViewportSize({ width, height: 900 });
                await row.scrollIntoViewIfNeeded();
                assert(await buyer.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "Active payout overflow");
                await row.screenshot({ path: process.env.APM_CAPTURE_DIR + "/payout-active-" + width + ".png" });
            }
        } finally {
            await buyer.setViewportSize({ width: 390, height: 844 });
        }
    }
    assert(await buyer.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "Horizontal overflow on mobile Portfolio");
    const { boxes } = await api(`/api/boxes?ownerScript=${buyerWallet.script}`);
    const box = boxes.find(row => row.marketId === marketId);
    assert(box && box.status === "watching");
    assert.equal(box.coins.length, 1);
    const [ticket] = box.coins;
    assert.deepEqual(ticket.assets, [{ assetId: market.terms.assets.yes, amount: "1" }]);
    const deposit = Number(ticket.valueSats);
    await exactBalance(buyer, buyerWallet.amount - price - deposit);

    step("Verify the filled order in the maker's Portfolio");
    await nav(maker, "Portfolio").click();
    const makerMatch = panel(maker, "Matched orders").getByRole("row")
        .filter({ has: maker.getByRole("link", { name: question, exact: true }) });
    await expect(makerMatch).toContainText(/cash-out matched/i);
    await expect(makerMatch).toContainText(String(price));
    if (funding) assert.deepEqual(forwarded, [funding]);

    if (withResolution) {
        if (enableLater) {
            step("Enable automatic payout for the seller's remaining share");
            const setup = maker.locator(".payout-setup");
            await setup.getByRole("button", { name: "Set up automatic payout", exact: true }).click();
            await expect(setup.locator("strong").first()).toHaveText("1 " + other);
            await setup.getByRole("button", { name: "Enable automatic payout", exact: true }).click();
            await expect(panel(maker, "Automatic payouts").getByRole("row").last()).toContainText(
                "0 " + outcome + ", 1 " + other, { timeout: 30_000 });
        }
        step("Wait for the scheduled close with the buyer offline");
        await buyer.close();
        await makerMatch.getByRole("link", { name: question, exact: true }).click();
        await expect.poll(async () => (await api(`/api${marketPath}`)).status, {
            timeout: Math.max(0, close - Date.now()) + 45_000,
            intervals: [1000, 2500],
        }).toBe("closed");

        step("Resolve with the creator's oracle");
        const resolve = panel(maker, "Resolve this market");
        await resolve.getByRole("radio", { name: `${outcome} wins`, exact: true }).check();
        await resolve.getByLabel(/^Note/).fill("Aurora finished ahead of Boreal.");
        await resolve.getByRole("checkbox", { name: /this cannot be undone/ }).check();
        const sign = resolve.getByRole("button", { name: `Sign and resolve: ${outcome}`, exact: true });
        await expect(sign).toBeEnabled({ timeout: 15_000 });
        if (interruptResult) {
            const confirm = resolve.getByRole("checkbox", { name: /this cannot be undone/ });
            await resolve.getByRole("radio", { name: other + " wins", exact: true }).check();
            await expect(confirm).not.toBeChecked();
            await expect(resolve.getByRole("button", { name: "Sign and resolve: " + other, exact: true })).toBeDisabled();
            await resolve.getByRole("radio", { name: outcome + " wins", exact: true }).check();
            await confirm.check();
            await resolve.getByLabel(/^Note/).fill("Official finish order puts Aurora first.");
            await expect(confirm).not.toBeChecked();
            await expect(sign).toBeDisabled();
            await confirm.check();
            if (process.env.APM_CAPTURE_DIR) {
                await resolve.screenshot({ path: process.env.APM_CAPTURE_DIR + "/sign-result.png" });
            }
            await recoverResult(marketPath, sign);
        } else {
            await sign.click();
        }
        await expect.poll(async () => (await api(`/api${marketPath}`)).vault.outcome, { timeout: 60_000 }).toBe("yes");

        step("Check the offline payout and reopen the buyer's Portfolio");
        const indexer = new RestIndexerProvider(arkServer.href);
        let payment;
        await expect.poll(async () => {
            const { vtxos } = await indexer.getVtxos({ scripts: [box.script] });
            const spent = vtxos.filter(coin => !coin.settledBy && coin.isSpent && coin.arkTxId &&
                (coin.txid !== withdrawn?.txid || coin.vout !== withdrawn?.vout) &&
                coin.value === deposit && coin.assets?.some(a => a.assetId === market.terms.assets.yes && a.amount === 1n));
            if (spent.length !== 1) return [];
            payment = spent[0].arkTxId;
            return (await indexer.getVtxos({ outpoints: [{ txid: payment, vout: 1 }] })).vtxos
                .map(coin => [coin.script, coin.value, coin.assets ?? []]);
        }, { timeout: 60_000 }).toEqual([[buyerWallet.script, unit + deposit, []]]);
        buyer = observe(await buyerContext.newPage());
        step("Find the saved market under Results after the buyer comes back online");
        await buyer.goto(new URL("/markets?saved=1&v=results", base).href);
        const result = buyer.locator("article.card").filter({ has: buyer.getByRole("link", { name: question, exact: true }) });
        await expect(result.locator(".board-payout .yes")).toContainText(outcome);
        await expect(result.locator(".board-payout .yes strong")).toHaveText(sats(unit));
        await nav(buyer, "Portfolio").click();
        await exactBalance(buyer, buyerWallet.amount - price + unit);
        step("Verify the actual payout from the indexer without the buyer's local trade log");
        await buyer.evaluate(script => localStorage.removeItem("apm.log." + script), buyerWallet.script);
        await buyer.reload();
        const history = panel(buyer, "Automatic payouts").locator(".payout-receipts")
            .filter({ has: buyer.getByRole("link", { name: question, exact: true }) });
        await history.scrollIntoViewIfNeeded();
        await expect(history.getByRole("status")).toHaveText("1 payout verified", { timeout: 30_000 });
        await expect(history.locator('.payout-progress [aria-current="step"]')).toHaveText("Paid");
        const receipt = history.locator(".payout-receipt");
        await expect(receipt).toHaveCount(1);
        await expect(receipt.locator("dd")).toHaveText([
            sats(unit + deposit), sats(unit), sats(deposit), "1 " + outcome, /.+/,
        ]);
        await expect(receipt.locator(".mono")).toHaveAttribute("title", payment);
        const proofRequest = url => url.origin === arkServer.origin && url.pathname === "/v1/indexer/virtualTxs"
            && url.search.includes(payment);
        await Promise.all([
            buyer.waitForRequest(request => proofRequest(new URL(request.url()))),
            history.getByRole("button", { name: "Verify again", exact: true }).click(),
        ]);
        await expect(history.getByRole("status")).toHaveText("1 payout verified", { timeout: 30_000 });
        if (enableLater) {
            step("Verify the losing share returned only its deposit");
            await nav(maker, "Portfolio").click();
            const seller = panel(maker, "Automatic payouts");
            await expect.poll(async () => (await api("/api/boxes?ownerScript=" + makerWallet.script)).boxes
                .find(b => b.marketId === marketId)?.coins.length, { timeout: 60_000 }).toBe(0);
            await maker.reload();
            await seller.locator(".payout-receipts").scrollIntoViewIfNeeded();
            await expect(seller.getByRole("status")).toHaveText("1 payout verified", { timeout: 30_000 });
            await expect(seller.locator('.payout-progress [aria-current="step"]')).toHaveText("Paid");
            await expect(seller.locator(".payout-receipt dd")).toHaveText([sats(330), sats(0), sats(330), "1 " + other, /.+/]);
        }
        for (const width of [320, 1440]) {
            await buyer.setViewportSize({ width, height: 900 });
            await expect(receipt).toBeVisible();
            assert(await buyer.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "Payout receipt overflow");
            if (process.env.APM_CAPTURE_DIR) await history.screenshot({ path: process.env.APM_CAPTURE_DIR + "/payout-" + width + ".png" });
        }

        step("Open the resolved market and recover verification after the indexer is briefly unavailable");
        await buyer.setViewportSize({ width: 390, height: 844 });
        let refused = 0;
        await buyer.route(proofRequest, route => {
            refused++;
            return route.abort("connectionreset");
        });
        await history.getByRole("link", { name: question, exact: true }).click();
        await expect(buyer).toHaveURL(new URL(marketPath, base).href);
        const position = panel(buyer, "Your bets");
        const marketReceipt = position.locator(".payout-receipts");
        await marketReceipt.scrollIntoViewIfNeeded();
        const retry = marketReceipt.getByRole("button", { name: "Retry verification", exact: true });
        await expect(retry).toBeVisible({ timeout: 30_000 });
        assert(refused > 0, "The indexer proof request was interrupted");
        await expect(marketReceipt.getByRole("status")).toContainText(/could not verify|proof is unavailable/i);
        await expect(position.locator('.payout-progress [aria-current="step"]').filter({ hasText: /^Paid$/ })).toHaveCount(0);
        await expect(marketReceipt.locator(".payout-receipt")).toHaveCount(0);
        await buyer.unroute(proofRequest);
        await retry.click();
        await expect(marketReceipt.getByRole("status")).toHaveText("1 payout verified", { timeout: 30_000 });
        await expect(marketReceipt.locator('.payout-progress [aria-current="step"]')).toHaveText("Paid");
        await expect(marketReceipt.locator(".payout-receipt .mono")).toHaveAttribute("title", payment);
    }
}
