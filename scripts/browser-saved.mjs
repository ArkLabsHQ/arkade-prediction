import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chromium, expect } from "@playwright/test";

const local = new Set(["127.0.0.1", "localhost"]);
const base = new URL(process.env.APM_URL ?? "http://127.0.0.1:41900");
assert(local.has(base.hostname), "Browser test only runs against loopback");
async function api(path) {
    const response = await fetch(new URL(path, base), { signal: AbortSignal.timeout(10_000), redirect: "error" });
    assert(response.ok, "GET " + path + ": " + response.status);
    return response.json();
}

const config = await api("/api/config");
assert.equal(config.network, "regtest");
assert.equal(config.admin, false);
assert(local.has(new URL(config.arkServerUrl).hostname), "The Arkade operator must also be on loopback");
const { markets } = await api("/api/markets?limit=200");
const listed = markets.filter(m => m.status !== "hidden");
assert(listed.length > 0, "Start the regtest app with at least one listed market");
const sprints = listed.filter(m => m.category === "Demo" && m.oracle.policy === "dev-oracle"
    && m.question === "Who wins the Arkade sprint?" && m.vault.phase === "resolved").slice(0, 2);

const board = new URL("/markets", base).href;
const savedBoard = new URL("/markets?saved=1", base).href;
const saved = page => page.getByRole("button", { name: "Saved markets", exact: true });
const save = (scope, question) => scope.getByRole("button", { name: "Save market " + question, exact: true });
const cards = page => page.locator("article.card");
const cardAt = (page, path) => cards(page).filter({ has: page.locator('a.q[href="' + path + '"]') });
const noSaves = page => page.getByRole("heading", { name: "No saved markets yet", exact: true });
const errors = [];
let stage = "start";
const step = name => { stage = name; console.log(name); };
function observe(page) {
    page.setDefaultTimeout(30_000);
    page.on("pageerror", error => errors.push(error.message));
    return page;
}

async function openSaved(page) {
    await page.goto(savedBoard);
    await page.locator(".board-empty, .board .card, .saved-unlisted").first().waitFor();
}

const browser = await chromium.launch();
try {
    const context = await browser.newContext({ viewport: { width: 320, height: 900 }, locale: "en-US" });
    const page = observe(await context.newPage());
    const sibling = observe(await context.newPage());

    step("Browse an empty Saved list and save a market from the board");
    await openSaved(page);
    await expect(saved(page)).toHaveAttribute("aria-pressed", "true");
    await expect(noSaves(page)).toBeVisible();
    await page.getByRole("button", { name: "Browse markets", exact: true }).click();
    await expect(page).toHaveURL(board);
    const path = await cards(page).first().locator("a.q").getAttribute("href");
    assert.match(path, /^\/markets\/[0-9a-f]{32}$/);
    const chosen = cardAt(page, path);
    const question = await chosen.locator("a.q").innerText();
    const boardButton = save(chosen, question);
    await expect(boardButton).toHaveAttribute("aria-pressed", "false");
    await boardButton.focus();
    await expect(boardButton).toBeFocused();
    await boardButton.press("Space");
    await expect(boardButton).toHaveAttribute("aria-pressed", "true");

    step("Filter to the saved market and check the view after reloading");
    await saved(page).click();
    await expect(page).toHaveURL(savedBoard);
    await page.reload();
    await page.locator(".board-empty, .board .card, .saved-unlisted").first().waitFor();
    await expect(saved(page)).toHaveAttribute("aria-pressed", "true");
    await expect(cards(page)).toHaveCount(1, { timeout: 15_000 });
    await expect(cards(page).locator("a.q")).toHaveAttribute("href", path);

    const search = page.getByRole("searchbox", { name: "Search", exact: true });
    await search.fill(randomUUID());
    await expect(page.getByRole("heading", { name: "No matching markets", exact: true })).toBeVisible();
    await expect(cards(page)).toHaveCount(0);
    await page.getByRole("button", { name: "Clear filters", exact: true }).click();
    await expect(search).toHaveValue("");
    await expect(page).toHaveURL(savedBoard);
    await expect(cards(page)).toHaveCount(1);
    for (const width of [320, 761, 941, 1440]) {
        await page.setViewportSize({ width, height: 900 });
        await expect(saved(page)).toBeVisible();
        await expect(cards(page)).toBeVisible();
        assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "Saved markets overflow at " + width + "px");
        const filter = page.getByRole("combobox", { name: "Filter by time" });
        const [searchBox, filterBox] = await Promise.all([search.boundingBox(), filter.boundingBox()]);
        assert(searchBox && filterBox && Math.abs(searchBox.y - filterBox.y) < 2, "Time filter wrapped at " + width + "px");
        if (process.env.APM_CAPTURE_DIR) await page.screenshot({ path: process.env.APM_CAPTURE_DIR + "/saved-" + width + ".png" });
    }

    step("Isolate saved markets by browser profile");
    const separate = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const other = observe(await separate.newPage());
    await openSaved(other);
    await expect(noSaves(other)).toBeVisible();
    step("Keep a failed save visible and retryable when browser storage is full");
    await other.getByRole("button", { name: "Browse markets" }).click();
    const otherSave = save(cardAt(other, path), question);
    await other.evaluate(() => {
        const original = Storage.prototype.setItem;
        Storage.prototype.setItem = function (key, value) {
            if (key.startsWith("apm.saved.")) {
                Storage.prototype.setItem = original;
                throw new DOMException("Test quota", "QuotaExceededError");
            }
            return original.call(this, key, value);
        };
    });
    await otherSave.click();
    await expect(other.getByRole("alert")).toContainText("Couldn’t update saved markets");
    await expect(otherSave).toHaveAttribute("aria-pressed", "false");
    await otherSave.click();
    await expect(otherSave).toHaveAttribute("aria-pressed", "true");
    await expect(other.getByRole("alert")).toHaveCount(0);
    await separate.close();

    step("Sync removal from the detail page to a second tab");
    await openSaved(sibling);
    await expect(cards(sibling)).toHaveCount(1);
    await cards(page).locator("a.q").click();
    await expect(page).toHaveURL(new URL(path, base).href);
    await page.locator(".market-detail").waitFor();
    await expect(page.getByRole("heading", { name: question, exact: true })).toBeVisible();
    const detailButton = save(page, question);
    await expect(detailButton).toHaveAttribute("aria-pressed", "true");
    await detailButton.click();
    await expect(detailButton).toHaveAttribute("aria-pressed", "false");
    await expect(noSaves(sibling)).toBeVisible();
    await expect(cards(sibling)).toHaveCount(0);

    step("Let users remove an unlisted market without losing the rest of the board");
    const unavailable = randomUUID().replaceAll("-", "");
    await page.evaluate(key => localStorage.setItem(key, "1"), "apm.saved." + config.network + "." + config.deploymentId + "." + unavailable);
    const missing = sibling.locator(".saved-unlisted");
    await expect(missing.getByRole("link")).toHaveAttribute("href", "/markets/" + unavailable);
    await missing.getByRole("button", { name: "Remove" }).click();
    await expect(noSaves(sibling)).toBeVisible();

    if (sprints.length === 2) {
        step("Keep both saved Sprint results even when their titles match");
        for (const sprint of sprints) {
            await page.goto(new URL("/markets/" + encodeURIComponent(sprint.id), base).href);
            await page.locator(".market-detail").waitFor();
            const sprintButton = save(page, sprint.question);
            await expect(sprintButton).toHaveAttribute("aria-pressed", "false");
            await sprintButton.click();
            await expect(sprintButton).toHaveAttribute("aria-pressed", "true");
        }
        await openSaved(page);
        await expect(cards(page)).toHaveCount(2);
        for (const sprint of sprints) {
            const sprintCard = cardAt(page, "/markets/" + sprint.id);
            await expect(sprintCard.locator(".saved-round")).toHaveAttribute("datetime", sprint.closeAt);
        }
        if (process.env.APM_CAPTURE_DIR) {
            await page.evaluate(() => window.scrollTo(0, 0));
            await page.screenshot({ path: process.env.APM_CAPTURE_DIR + "/saved-sprints.png" });
        }
        await save(cards(page).first(), sprints[0].question).press("Enter");
        await expect(cards(page)).toHaveCount(1);
        await expect(saved(page)).toBeFocused();
    }

    const closed = listed.find(m => m.status === "closed") ?? listed.find(m => m.vault.phase === "resolved");
    if (closed) {
        step("Honor a server close between board clock updates");
        const slow = observe(await browser.newPage());
        await slow.clock.setFixedTime(new Date(Date.parse(closed.closeAt) - 2000));
        await slow.goto(new URL("/markets/" + closed.id, base).href);
        await save(slow, closed.question).click();
        await openSaved(slow);
        await expect(cards(slow).locator(".cd")).toHaveText("Closed");
        await slow.close();
    }

    assert.deepEqual(errors, [], "Unhandled page errors");
    console.log("Saved markets browser journey passed");
} catch (error) {
    console.error("Saved markets browser journey failed during: " + stage);
    throw error;
} finally {
    await browser.close();
}
