import { createHash } from "node:crypto";
import { readFile, writeFile, readdir } from "node:fs/promises";
import data from "../data/milkonomy.json" with { type: "json" };
import {
  CURRENT_URL, MANIFEST_URL, requiredItems, validateManifest, shardUrl,
  normalizeShards, normalizeCurrent, mergeSnapshots, mapLimit,
} from "../src/data.js";
import { buildIndices, dayKey } from "../src/indices.js";
import { pack, unpack, compactIndex, validateIndex, inWindow, seriesKeys } from "../src/archive.js";

const dir = process.argv[2];
if (!dir) throw new Error("Provide the market-data checkout directory");
const read = async (file) => JSON.parse(await readFile(dir + "/" + file, "utf8"));
const save = (file, value) => writeFile(dir + "/" + file, JSON.stringify(value) + "\n");
async function get(url, retries = 2) {
  for (let attempt = 0; ; attempt++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(30000) });
      if (!r.ok) throw new Error(url + " HTTP " + r.status);
      return await r.json();
    } catch (e) {
      if (attempt >= retries) throw e;
      await new Promise((resolve) => setTimeout(resolve, 1500 * (attempt + 1)));
    }
  }
}

const files = await readdir(dir);
const previous = files.includes("index.json") ? await read("index.json") : null;
const items = requiredItems(data).sort();
const sameRules = previous?.source.commit === data.source.commit && previous?.format === 1;
const latest = [];
const officialURL = "https://www.milkywayidle.com/game_data/marketplace.json";
const milkonomyURL = "https://raw.githubusercontent.com/Polokikiki/Milkonomy/gh-pages/data/market.json";
for (const url of [officialURL, milkonomyURL, CURRENT_URL]) {
  try {
    const s = normalizeCurrent(await get(url, 0), items);
    if (!Number.isSafeInteger(s.time) || s.time > Date.now() / 1000 + 300 ||
        Object.keys(s.prices).length < items.length * 0.95)
      throw new Error("Unexpected timestamp or insufficient quotes");
    console.log(url, s.time);
    latest.push(s);
  } catch (e) {
    console.warn("Skipping", url, e.message);
  }
}
let archiveTime = previous?.archiveTime ?? 0;
let history = [];
try {
  const manifest = validateManifest(await get(MANIFEST_URL));
  if (!sameRules || manifest.latestSnapshot.timestamp > archiveTime) {
    const shards = await mapLimit(items, 4, async (id) => {
      const entry = manifest.items[id]?.variants?.["0"];
      if (!entry) throw new Error("Missing manifest entry " + id);
      const shard = await get(shardUrl(entry.path));
      if (shard.itemHrid !== id || !shard.rows?.some((r) => r.time === entry.latestTime))
        throw new Error("Incomplete shard " + id);
      return shard;
    });
    history = normalizeShards(shards, manifest);
    archiveTime = manifest.latestSnapshot.timestamp;
  }
} catch (e) {
  if (!previous) throw e;
  console.warn("Retrying archive sync next run:", e.message);
}

// Optional one-time import from the original snapshots, never daily medians.
const originals = [];
if (process.argv[3]) {
  const root = process.argv[3];
  const paths = (await readdir(root, { recursive: true })).filter((p) =>
    /^\d{4}\/\d{2}\/\d{2}\/\d+\.json$/.test(p));
  for (const path of paths.sort()) {
    const payload = JSON.parse(await readFile(root + "/" + path, "utf8"));
    const s = normalizeCurrent(payload, items);
    if (!path.endsWith("/" + s.time + ".json")) throw new Error(path);
    originals.push(s);
  }
  console.log("Original snapshots:", originals.length);
}
const incoming = mergeSnapshots(originals, history, latest.reverse());
if (!incoming.length) throw new Error("No valid market response");
const monthOf = (s) => dayKey(s.time).slice(0, 7);
const months = [...new Set([
  ...files.filter((f) => /^\d{4}-\d\d.json$/.test(f)).map((f) => f.slice(0, 7)),
  ...incoming.map(monthOf),
])].sort();
if (previous && previous.last > incoming.at(-1).time)
  incoming.push(...unpack(previous.tail));
const windowRows = [];
const series = Object.fromEntries(seriesKeys.map((k) => [k, []]));
const last = incoming.at(-1).time;
for (const month of months) {
  const path = month + ".json", barsPath = month + ".bars.json";
  const fresh = incoming.filter((s) => monthOf(s) === month);
  const exists = files.includes(path);
  if (!fresh.length && sameRules && month < dayKey(last - 400 * 86400).slice(0, 7)) continue;
  const old = exists ? await read(path) : null;
  const rows = mergeSnapshots(old ? unpack(old) : [], fresh);
  const ids = [...new Set([...(old?.items ?? []), ...items])].sort();
  const packed = pack(rows, ids);
  const changed = JSON.stringify(old) !== JSON.stringify(packed);
  if (changed) await save(path, packed);
  let bars;
  if (changed || !sameRules || !files.includes(barsPath)) {
    bars = (await buildIndices(data, rows)).series;
    await save(barsPath, bars);
  } else bars = await read(barsPath);
  windowRows.push(...rows.filter((s) => inWindow(s.time, last)));
  for (const key of seriesKeys)
    series[key].push(...bars[key].filter((b) => inWindow(b.last, last)));
}
if (!seriesKeys.every((k) => series[k].length)) throw new Error("Incomplete indices");
const index = validateIndex({
  archiveTime, format: 1, level: data.defaults.level, source: data.source,
  first: windowRows[0].time, last, count: windowRows.length, series,
  months: [...new Set(windowRows.map(monthOf))],
  tail: pack(windowRows.filter((s) => dayKey(s.time) === dayKey(last)), items),
}, data);
const file = compactIndex(index);
const revision = createHash("sha256").update(JSON.stringify(file)).digest("hex");
await save("index.json", { ...file, revision });
await save("version.json", { revision, last, count: index.count });
console.log(items.length, "items,", months.length, "months,", index.count, "window snapshots through", last);
