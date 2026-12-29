import { readFile, writeFile, readdir } from "node:fs/promises";
import data from "../data/milkonomy.json" with { type: "json" };
import {
  CURRENT_URL, MANIFEST_URL, requiredItems, validateManifest, shardUrl,
  normalizeShards, normalizeCurrent, mergeSnapshots, mapLimit,
} from "../src/data.js";
import { buildIndices, dayKey } from "../src/indices.js";
import { pack, unpack, validateIndex, inWindow, seriesKeys } from "../src/archive.js";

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
const manifest = validateManifest(await get(MANIFEST_URL));
const items = requiredItems(data).sort();
const archiveTime = manifest.latestSnapshot.timestamp;
const repeat = previous?.archiveTime === archiveTime &&
  previous?.source.commit === data.source.commit && previous?.format === 1;
const shards = repeat ? [] : await mapLimit(items, 4, async (id) => {
  const entry = manifest.items[id]?.variants?.["0"];
  if (!entry) throw new Error("Missing manifest entry " + id);
  const shard = await get(shardUrl(entry.path));
  if (shard.itemHrid !== id || !shard.rows?.length ||
      !shard.rows.some((r) => r.time === entry.latestTime))
    throw new Error("Incomplete shard " + id);
  return shard;
});
const current = normalizeCurrent(await get(CURRENT_URL), items);
if (!Object.keys(current.prices).length) throw new Error("Empty latest snapshot");
const latest = [current];
try {
  const official = normalizeCurrent(await get(
    "https://www.milkywayidle.com/game_data/marketplace.json", 0,
  ), items);
  if (official.time > current.time && official.time <= Date.now() / 1000 + 300 &&
      Object.keys(official.prices).length >= items.length * 0.95)
    latest.push(official);
  console.log("Official snapshot", official.time, "upstream archive", archiveTime);
} catch (e) {
  console.warn("Official snapshot unavailable, using archived quotes:", e.message);
}
const incoming = mergeSnapshots(normalizeShards(shards, manifest), latest);
if (repeat && previous.last >= incoming.at(-1).time) {
  console.log("No newer snapshots; retaining", previous.count, "window snapshots");
  process.exit(0);
}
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
  const sameRules = previous?.source.commit === data.source.commit && previous?.format === 1;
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
await save("index.json", index);
console.log(items.length, "items,", months.length, "months,", index.count, "window snapshots through", last);
