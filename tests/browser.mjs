import { chromium } from "playwright-core";
import { readFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import assert from "node:assert/strict";
import snapshots from "./fixtures/official-snapshots.json" with { type: "json" };
import data from "../data/milkonomy.json" with { type: "json" };
import { livePlayerState } from "./player-fixture.js";
import { requiredItems } from "../src/data.js";
import { buildIndices, dayKey } from "../src/indices.js";
import { pack, compactIndex } from "../src/archive.js";
import { selectionChange, signedPercent } from "../src/performance.js";
import { money } from "../src/chart.js";
const items = requiredItems(data),
  latest = snapshots.at(-1).time;
const payloads = {};
const manifest = {
  version: 1,
  latestSnapshot: { timestamp: latest },
  items: {},
};
for (const id of items) {
  const path = `items/items_${id.split("/").at(-1)}__0.json`;
  const rows = snapshots
    .filter((s) => s.prices[id])
    .map((s) => ({
      time: s.time,
      a: s.prices[id].ask,
      b: s.prices[id].bid,
      p: s.prices[id].average,
      v: s.prices[id].volume,
    }));
  manifest.items[id] = {
    variants: {
      0: {
        path,
        rows: rows.length,
        latestTime: latest,
        hourlyRetentionDays: 60,
      },
    },
  };
  payloads[path] = { itemHrid: id, variant: 0, rows };
}
payloads["manifest.json"] = manifest;
payloads["api.json"] = {
  timestamp: latest,
  marketData: Object.fromEntries(
    Object.entries(snapshots.at(-1).prices).map(([id, q]) => [
      id,
      { 0: { a: q.ask, b: q.bid, v: q.volume, p: q.average } },
    ]),
  ),
};
const month = dayKey(latest).slice(0, 7);
payloads[month + ".json"] = pack(snapshots, items);
payloads["version.json"] = { revision: "test" };
payloads["index.json"] = compactIndex({
  revision: "test",
  format: 1, level: 105, source: data.source, count: snapshots.length,
  first: snapshots[0].time, last: latest, months: [month],
  series: (await buildIndices(data, snapshots)).series,
  tail: pack(snapshots.filter((s) => dayKey(s.time) === dayKey(latest)), items),
});
const script = await readFile("mwi-profit-indices.user.js", "utf8");
const launchOptions = {
  executablePath:
    process.env.CHROMIUM_PATH ||
    (existsSync("/usr/bin/chromium") ? "/usr/bin/chromium" : undefined),
  headless: true,
  args: ["--no-sandbox"],
};
async function configurePage(page) {
  await page.route("https://www.milkywayidle.com/**", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>MWI Userscript Test</title><body style="background:#071019;color:#677b96;font-family:sans-serif"><h2>MWI 游戏页面 · 脚本集成测试</h2><p>使用真实公开行情测试样本；页面背景为测试容器。</p></body></html>',
    }),
  );
  await page.addInitScript(
    ({ payloads, latest }) => {
      Date.now = () => latest * 1000;
      window.unsafeWindow = window;
      window.GM_getValue = (k, d) =>
        k === "options"
          ? { minLevel: 1, minVolume: 0, tax: 0, requireVolume: false }
          : JSON.parse(localStorage.getItem("gm:" + k) || "null") ?? d;
      window.GM_setValue = (k, v) =>
        localStorage.setItem("gm:" + k, JSON.stringify(v));
      window.mockOffline = false;
      window.requests = 0;
      window.GM_xmlhttpRequest = (opts) => {
        window.requests++;
        setTimeout(() => {
          if (window.mockOffline) {
            opts.onerror();
            return;
          }
          const path = opts.url.includes("/items/")
            ? "items/" + opts.url.split("/").at(-1)
            : opts.url.split("/").at(-1);
          const d = payloads[path];
          opts.onload({
            status: d ? 200 : 404,
            responseText: JSON.stringify(d || {}),
          });
        }, 0);
      };
    },
    { payloads, latest },
  );
}
const browser = await chromium.launch(launchOptions);
try {
  const page = await browser.newPage({
      viewport: { width: 1400, height: 1100 },
    }),
    errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await configurePage(page);
  await page.goto("https://www.milkywayidle.com/game");
  await page.addScriptTag({ content: script });
  const launch = page.getByRole("button", { name: "◈ 利润指数" });
  assert.equal(await launch.count(), 1);
  assert.equal(await page.locator("section.panel").isVisible(), false);
  await launch.click();
  await page.getByText("行情与指数已更新。", { exact: true }).waitFor();
  assert.equal(await page.locator(".card").count(), 3);
  assert.equal(await page.locator(".chart svg").count(), 3);
  assert.equal(await page.locator("input").count(), 0);
  assert.equal(
    await page
      .getByRole("button", { name: "更新装备数据", exact: true })
      .isDisabled(),
    true,
  );
  async function checkDetails(open, count) {
    await page.waitForFunction(
      ({ open, count }) => {
        const details = document
          .getElementById("mwi-profit-index-host")
          .shadowRoot.querySelectorAll(".card details");
        return (
          details.length === count && [...details].every((d) => d.open === open)
        );
      },
      { open, count },
    );
  }
  await checkDetails(false, 3);
  await page.locator(".card summary").first().click();
  await checkDetails(true, 3);
  for (const detail of await page.locator(".card details").all()) {
    const count = await detail.locator("tbody tr").count();
    assert.ok(count > 0 && count <= 5);
    assert.match(
      await detail.locator("summary").innerText(),
      new RegExp(`（${count} 项）`),
    );
  }
  await page.getByRole("button", { name: "挤奶", exact: true }).click();
  await checkDetails(true, 1);
  await page.locator(".card summary").click();
  await checkDetails(false, 1);
  await page.getByRole("button", { name: "综合指数", exact: true }).click();
  await checkDetails(false, 3);
  await page.locator(".card summary").first().click();
  await checkDetails(true, 3);
  assert.match(await page.locator("tbody td").first().innerText(), /^(挤奶|采集|伐木) · /);
  assert.equal(await page.evaluate(() => window.requests), 2);
  assert.deepEqual(await page.evaluate(() => indexedDB.databases()), []);
  const defaultValues = await page.locator(".value").allTextContents();
  assert.ok(defaultValues.every((t) => t.includes("M")));
  const mode = page.getByRole("button", { name: /切换模式/ });
  await mode.click();
  await page.locator(".status.error").waitFor();
  assert.match(await page.locator(".status").innerText(), /完整角色/);
  assert.match(await mode.innerText(), /默认配装/);
  assert.deepEqual(
    await page.locator(".value").allTextContents(),
    defaultValues,
  );
  // Use real React 16 containers/Fibers, not a hand-written modern root.
  // This reproduces logged-in players being invisible to the old reader.
  await page.addScriptTag({
    path: "node_modules/react/umd/react.production.min.js",
  });
  await page.addScriptTag({
    path: "node_modules/react-dom/umd/react-dom.production.min.js",
  });
  await page.evaluate((state) => {
    const root = document.createElement("div");
    root.id = "root";
    document.body.append(root);
    class Game extends React.Component {
      constructor(props) {
        super(props);
        this.state = state;
      }
      render() {
        return React.createElement(
          "div",
          null,
          this.state.character?.name || "未登录",
        );
      }
    }
    window.fixtureGame = ReactDOM.render(React.createElement(Game), root);
  }, livePlayerState());
  await mode.click();
  await page.waitForFunction(() =>
    [
      ...document
        .getElementById("mwi-profit-index-host")
        .shadowRoot.querySelectorAll("button"),
    ].some(
      (button) => button.textContent.startsWith("切换模式") && !button.disabled,
    ),
  );
  assert.doesNotMatch(await page.locator(".status").innerText(), /更新失败/);
  await page
    .getByRole("button", { name: "切换模式：当前玩家", exact: true })
    .waitFor();
  assert.notDeepEqual(
    await page.locator(".value").allTextContents(),
    defaultValues,
  );
  assert.match(await page.locator("header .muted").innerText(), /测试角色/);
  await checkDetails(true, 3);
  // Match live handlers: replace Dict objects on equipment/house/slot updates.
  const withEquipment = await page.locator(".value").allTextContents();
  await page.evaluate(() =>
    window.fixtureGame.setState({
      equipmentActionTypeBuffsDict: {},
      houseActionTypeBuffsDict: {},
      actionTypeDrinkSlotsDict: {},
    }),
  );
  await page.getByRole("button", { name: "更新装备数据", exact: true }).click();
  await page.waitForFunction(() =>
    [
      ...document
        .getElementById("mwi-profit-index-host")
        .shadowRoot.querySelectorAll("button"),
    ].some(
      (button) => button.textContent === "更新装备数据" && !button.disabled,
    ),
  );
  assert.doesNotMatch(await page.locator(".status").innerText(), /更新失败/);
  assert.notDeepEqual(
    await page.locator(".value").allTextContents(),
    withEquipment,
  );
  assert.equal(
    await page
      .getByRole("button", { name: "更新装备数据", exact: true })
      .count(),
    1,
  );
  assert.equal(
    await page.getByRole("button", { name: "刷新行情", exact: true }).count(),
    1,
  );
  // Market refresh keeps the configuration; the separate equipment button reads a new role/configuration.
  await page.evaluate(() => {
    const state = window.fixtureGame.state;
    window.fixtureGame.setState({
      character: { ...state.character, name: "第二角色" },
      personalActionTypeBuffsDict: {}, // Drop the previous role's +2 milking levels.
      characterSkillMap: Object.fromEntries(
        Object.entries(state.characterSkillMap).map(([key, skill]) => [
          key,
          { ...skill, level: 19 },
        ]),
      ),
    });
    // Exercise the legacy DOM marker fallback, including a committed rerender.
    delete document.getElementById("root")._reactRootContainer;
  });
  const beforeRefresh = await page.locator(".value").allTextContents();
  await page.getByRole("button", { name: "刷新行情", exact: true }).click();
  await page.waitForFunction(() =>
    [
      ...document
        .getElementById("mwi-profit-index-host")
        .shadowRoot.querySelectorAll("button"),
    ].some((b) => b.textContent === "刷新行情" && !b.disabled),
  );
  assert.match(await page.locator("header .muted").innerText(), /测试角色/);
  assert.deepEqual(
    await page.locator(".value").allTextContents(),
    beforeRefresh,
  );
  await checkDetails(true, 3);
  assert.equal(
    await page
      .getByRole("button", { name: "更新装备数据", exact: true })
      .isDisabled(),
    false,
  );
  await page.getByRole("button", { name: "更新装备数据", exact: true }).click();
  await page.getByText(/请检查角色等级和数据源。/).waitFor();
  assert.match(await page.locator("header .muted").innerText(), /第二角色/);
  assert.equal(await page.locator(".chart svg").count(), 0);
  // Only milking can cross level 20. Re-read the diet without a page reload.
  await page.evaluate(() => window.fixtureGame.setState({
    actionTypeDrinkSlotsDict: {
      "/action_types/milking": [{ itemHrid: "/items/milking_tea" }],
    },
  }));
  await page.getByRole("button", { name: "更新装备数据", exact: true }).click();
  await page.locator(".chart svg").first().waitFor();
  assert.equal(await page.locator(".chart svg").count(), 1);
  await page.evaluate(() => window.fixtureGame.setState({ actionTypeDrinkSlotsDict: {} }));
  await page.getByRole("button", { name: "更新装备数据", exact: true }).click();
  await page.getByText(/请检查角色等级和数据源。/).waitFor();
  assert.equal(await page.locator(".chart svg").count(), 0);
  await mode.click();
  await page
    .getByRole("button", { name: "切换模式：默认配装", exact: true })
    .waitFor();
  assert.deepEqual(
    await page.locator(".value").allTextContents(),
    defaultValues,
  );
  assert.equal(
    await page.getByRole("button", { name: "刷新行情", exact: true }).count(),
    1,
  );
  await checkDetails(true, 3);
  await page.getByRole("button", { name: "周线", exact: true }).click();
  await checkDetails(true, 3);
  assert.equal(
    await page
      .getByRole("button", { name: "周线", exact: true })
      .getAttribute("aria-pressed"),
    "true",
  );
  await page.getByRole("button", { name: "月线", exact: true }).click();
  assert.equal(await page.locator(".chart svg").count(), 3);
  await page.getByRole("button", { name: "采集", exact: true }).click();
  assert.equal(await page.locator(".card").count(), 1);
  await checkDetails(true, 1);
  await page.locator(".card summary").focus();
  await page.keyboard.press("Enter");
  await checkDetails(false, 1);
  await page.getByRole("button", { name: "伐木", exact: true }).click();
  await checkDetails(false, 1);
  await page.getByLabel("显示时间范围").selectOption("30");
  await checkDetails(false, 1);
  await page.getByRole("button", { name: "采集", exact: true }).click();
  await checkDetails(false, 1);
  await page.locator(".card summary").click();
  await checkDetails(true, 1);
  assert.ok((await page.locator("tbody tr").count()) > 0);
  assert.ok((await page.locator("tbody tr").count()) <= 3);
  await page.getByRole("button", { name: "日线", exact: true }).click();
  await checkDetails(true, 1);
  await page.locator("svg g").first().focus();
  await page.keyboard.press("Enter");
  assert.match(await page.locator(".stats").innerText(), /开 .*高 .*低 .*收/);
  assert.match(await page.locator(".change").innerText(), /无前收/);
  const expectedBars = (await buildIndices(data, snapshots)).series.foraging;
  const candles = page.locator("svg g[data-candle]");
  const lastIndex = expectedBars.length - 1;
  async function checkChange(first, last) {
    const expected = selectionChange(expectedBars, first, last);
    assert.equal(
      await page.locator(".value").innerText(),
      money(expected.close) + " / 日",
    );
    const text = await page.locator(".change").innerText();
    assert.ok(text.includes(expectedBars[Math.min(first, last)].day));
    assert.ok(
      text.includes(
        `${expected.delta > 0 ? "+" : ""}${money(expected.delta)}（${signedPercent(expected.percent)}）`,
      ),
    );
    assert.equal(
      await page.locator(".value").getAttribute("class"),
      `value ${expected.direction}`,
    );
    assert.equal(
      await page.locator(".change").getAttribute("class"),
      `change ${expected.direction}`,
    );
    const sizes = await page.locator(".quote").evaluate((el) => ({
      big: parseFloat(getComputedStyle(el.querySelector(".value")).fontSize),
      small: parseFloat(getComputedStyle(el.querySelector(".change")).fontSize),
      color: getComputedStyle(el.querySelector(".value")).color,
      changeColor: getComputedStyle(el.querySelector(".change")).color,
    }));
    assert.ok(sizes.small < sizes.big);
    assert.equal(sizes.color, sizes.changeColor);
    assert.equal(
      await page.locator('svg g[aria-pressed="true"]').count(),
      Math.abs(last - first) + 1,
    );
  }
  await candles.nth(1).click();
  await checkChange(1, 1);
  await candles.nth(lastIndex).click({ modifiers: ["Shift"] });
  await checkChange(1, lastIndex);
  await page.getByRole("button", { name: "选取区间", exact: true }).click();
  await candles.nth(lastIndex).click();
  await candles.nth(1).click();
  await checkChange(1, lastIndex);
  await page.getByRole("button", { name: "全部范围", exact: true }).click();
  assert.match(await page.locator(".change").innerText(), /无前收/);
  assert.equal(
    await page.locator('svg g[aria-pressed="true"]').count(),
    expectedBars.length,
  );
  await candles.nth(1).focus();
  await page.keyboard.press("Enter");
  await candles.nth(lastIndex).focus();
  await page.keyboard.press("Shift+Enter");
  await checkChange(1, lastIndex);
  await candles.nth(lastIndex).click();
  await checkChange(lastIndex, lastIndex);

  await page.getByRole("button", { name: "综合指数", exact: true }).click();
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("section.panel").isVisible(), false);
  assert.equal(await launch.getAttribute("aria-expanded"), "false");
  await launch.click();
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.locator("section.panel").isVisible(), true);
  assert.equal(
    await page.evaluate(
      () => document.documentElement.scrollWidth > innerWidth,
    ),
    false,
  );
  await page.setViewportSize({ width: 1400, height: 1100 });
  await mkdir("artifacts", { recursive: true });
  await page.screenshot({
    path: "artifacts/indices-preview.png",
    fullPage: true,
  });
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "导出 JSON", exact: true }).click();
  assert.equal((await download).suggestedFilename(), "mwi-profit-indices.json");
  // A fresh page must reuse persistent caches without any network requests.
  await page.reload();
  await page.addScriptTag({ content: script });
  await page.getByRole("button", { name: "◈ 利润指数" }).click();
  await page.getByText("行情与指数已更新。", { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.requests), 0);
  assert.equal(await page.locator(".chart svg").count(), 3);
  // Cleanup must be opt-in and scoped to this script, even on a shared game origin.
  await page.evaluate(async () => {
    for (const name of ["mwi-profit-indices", "other-game-storage"]) {
      await new Promise((resolve, reject) => {
        const open = indexedDB.open(name, 1);
        open.onupgradeneeded = () => {
          open.result.createObjectStore("cache").put([{ time: 1, prices: {} }], "snapshots");
        };
        open.onsuccess = () => { open.result.close(); resolve(); };
        open.onerror = () => reject(open.error);
      });
    }
  });
  const reminder = page.getByRole("dialog", { name: "发现旧版行情缓存" });
  for (const later of [true, false]) {
    await page.reload();
    await page.addScriptTag({ content: script });
    await reminder.waitFor();
    assert.equal(await reminder.getByText("旧版使用了过多网页缓存，会导致游戏告警", { exact: true }).count(), 1);
    assert.equal(await page.evaluate(() => window.requests), 0);
    assert.equal(await page.locator("section.panel").isVisible(), false);
    await reminder.getByRole("button", {
      name: later ? "稍后提醒" : "前往备份与清理",
    }).click();
    await reminder.waitFor({ state: "hidden" });
  }
  await page.getByText("行情与指数已更新。", { exact: true }).waitFor();
  const backupFile = page.waitForEvent("download");
  await page.getByRole("button", { name: "导出旧版行情备份" }).click();
  const saved = await backupFile;
  assert.equal(saved.suggestedFilename(), "mwi-history-backup.json");
  assert.deepEqual(JSON.parse(await readFile(await saved.path(), "utf8")), [
    { time: 1, prices: {} },
  ]);
  const clean = page.getByRole("button", { name: "清理旧版行情缓存" });
  for (const confirm of [false, true]) {
    const dialog = page.waitForEvent("dialog");
    const click = clean.click();
    const prompt = await dialog;
    assert.match(prompt.message(), /永久删除本脚本旧版行情缓存/);
    if (confirm) await prompt.accept();
    else await prompt.dismiss();
    await click;
  }
  await page.getByText("旧版行情缓存已清理。", { exact: true }).waitFor();
  const counts = await page.evaluate(async () => Promise.all(
    ["mwi-profit-indices", "other-game-storage"].map((name) => new Promise((resolve) => {
      const r = indexedDB.open(name);
      r.onsuccess = () => {
        const q = r.result.transaction("cache").objectStore("cache").count();
        q.onsuccess = () => { r.result.close(); resolve(q.result); };
      };
    })),
  ));
  assert.deepEqual(counts, [0, 1]);
  await page.locator(".settings summary").click();
  // Manual refresh checks the two small endpoints, not every history shard.
  await page.getByRole("button", { name: "刷新行情", exact: true }).click();
  await page.waitForFunction(() => {
    const root = document.getElementById("mwi-profit-index-host").shadowRoot;
    return [...root.querySelectorAll("button")].some(
      (b) => b.textContent === "刷新行情" && !b.disabled,
    );
  });
  assert.equal(await page.evaluate(() => window.requests), 2);
  // An interrupted download can leave shards without a merged snapshot.
  await page.evaluate(async () => new Promise((resolve, reject) => {
    const r = indexedDB.open("mwi-profit-indices");
    r.onsuccess = () => {
      const tx = r.result.transaction("cache", "readwrite");
      tx.objectStore("cache").put({ data: { rows: [42] } }, "shard:/items/milk");
      tx.oncomplete = () => { r.result.close(); resolve(); };
      tx.onabort = () => reject(tx.error);
    };
  }));
  await page.reload();
  await page.addScriptTag({ content: script });
  await reminder.getByText("前往备份与清理").click();
  await page.getByText("行情与指数已更新。", { exact: true }).waitFor();
  const partial = page.waitForEvent("download");
  await page.getByRole("button", { name: "导出旧版行情备份" }).click();
  assert.deepEqual(JSON.parse(await readFile(await (await partial).path(), "utf8")), [
    { key: "shard:/items/milk", value: { data: { rows: [42] } } },
  ]);
  page.once("dialog", (dialog) => dialog.accept());
  await clean.click();
  await page.getByText("旧版行情缓存已清理。", { exact: true }).waitFor();
  // Offline fresh caches need no connection; an explicit refresh discloses failure.
  await page.reload();
  await page.evaluate(() => (window.mockOffline = true));
  await page.addScriptTag({ content: script });
  await page.getByRole("button", { name: "◈ 利润指数" }).click();
  assert.equal(await reminder.count(), 0);
  await page.getByText("行情与指数已更新。", { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.requests), 0);
  await page.getByRole("button", { name: "刷新行情", exact: true }).click();
  await page
    .getByText("行情已载入；部分请求使用缓存或存在数据提示。", { exact: true })
    .waitFor();
  assert.equal(await page.locator(".chart svg").count(), 3);
  assert.ok((await page.locator(".warning").count()) > 0);
  // An unavailable provider in a fresh profile yields a retryable visible error, not fictional candles.
  const isolated = await browser.newContext();
  const empty = await isolated.newPage();
  await empty.route("**/*", (r) =>
    r.fulfill({
      contentType: "text/html",
      body: "<body>Empty cache test</body>",
    }),
  );
  await empty.goto("https://www.milkywayidle.com/game");
  await empty.evaluate(() => {
    window.GM_getValue = (k, d) => d;
    window.GM_setValue = () => {};
    window.GM_xmlhttpRequest = (o) => setTimeout(() => o.onerror(), 0);
  });
  await empty.addScriptTag({ content: script });
  await empty.getByRole("button", { name: "◈ 利润指数" }).click();
  await empty.locator(".status.error").waitFor();
  assert.match(
    await empty.locator(".status.error").innerText(),
    /没有本地缓存/,
  );
  assert.equal(await empty.locator("svg").count(), 0);
  await isolated.close();
  assert.deepEqual(errors, []);
  // Close and restart Chromium with the same disk profile, not just a page reload.
  await mkdir("work", { recursive: true });
  const profile = await mkdtemp("work/browser-cache-");
  try {
    for (const reopening of [false, true]) {
      const context = await chromium.launchPersistentContext(
        profile,
        launchOptions,
      );
      try {
        const persisted = await context.newPage();
        await configurePage(persisted);
        await persisted.goto("https://www.milkywayidle.com/game");
        await persisted.addScriptTag({ content: script });
        await persisted.getByRole("button", { name: "◈ 利润指数" }).click();
        await persisted
          .getByText("行情与指数已更新。", { exact: true })
          .waitFor();
        assert.equal(
          await persisted.evaluate(() => window.requests),
          reopening ? 0 : 2,
        );
        assert.equal(await persisted.locator(".chart svg").count(), 3);
      } finally {
        await context.close();
      }
    }
  } finally {
    await rm(profile, { recursive: true, force: true });
  }
  console.log(
    "Browser PASS: mount, M units, fixed rules, player modes, missing role, configuration refresh, shared details across tabs/periods/ranges/modes, periods, constituents, keyboard, mobile, export, zero-request cache reload and browser restart, selective manual refresh, offline cache and retryable failure.",
  );
} finally {
  await browser.close();
}
