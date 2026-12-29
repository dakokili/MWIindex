import { DAY, dayKey, buildIndices } from "./indices.js";
import { DEFAULT_OPTIONS, SKILLS, GROUPS } from "./model.js";
import { mergeSnapshots } from "./data.js";

// Archive columns are item IDs. An absent observation is distinct from a null quote.
export function pack(snapshots, items) {
  return {
    items,
    rows: snapshots.map(({ time, prices }) => [
      time,
      ...items.map((id) => {
        const q = prices[id];
        return q ? [q.ask, q.bid, q.average, q.volume] : null;
      }),
    ]),
  };
}

export function unpack({ items, rows }) {
  if (!items.length || !rows.length) throw new Error("行情归档为空");
  return rows.map(([time, ...quotes]) => {
    if (!Number.isSafeInteger(time) || quotes.length !== items.length)
      throw new Error("行情归档格式错误");
    const prices = {};
    quotes.forEach((q, i) => {
      if (!q) return;
      if (!Array.isArray(q) || q.length !== 4 || !q.every((v) => v === null || Number.isFinite(v)))
        throw new Error("归档报价错误");
      const [ask, bid, average, volume] = q;
      prices[items[i]] = { ask, bid, average, volume };
    });
    return { time, prices };
  });
}

export const seriesKeys = [...Object.keys(SKILLS), ...Object.keys(GROUPS)];
export function validateIndex(index, data) {
  if (index?.format !== 1 || index.source?.commit !== data.source.commit ||
      index.level !== data.defaults.level || !Number.isSafeInteger(index.last) ||
      !Number.isSafeInteger(index.first) || index.first > index.last ||
      !index.months?.length || !index.months.every((m) => /^\d{4}-\d\d$/.test(m)) ||
      !seriesKeys.every((k) => Array.isArray(index.series?.[k]) &&
        index.series[k].every((b) => b.day === dayKey(b.last) && Number.isFinite(b.close) &&
          b.members?.every((m) => m.name && Array.isArray(m.diet)))))
    throw new Error("仓库指数版本或数据不匹配");
  const tail = unpack(index.tail);
  if (tail.at(-1).time !== index.last || tail.some((s) => dayKey(s.time) !== dayKey(index.last)))
    throw new Error("仓库最新交易日不完整");
  return index;
}

// Keep complete Shanghai days at the left edge. Never truncate a day's volume.
export function inWindow(time, last) {
  return dayKey(time) >= dayKey(last - 399 * DAY);
}

export async function defaultResult(index, data, current) {
  const { first, last, series, source } = index;
  const result = { first, last, series, source, options: DEFAULT_OPTIONS };
  if (!current || current.time <= last) return result;
  const same = dayKey(last) === dayKey(current.time);
  const tail = same ? mergeSnapshots(unpack(index.tail), [current]) : [current];
  const recent = await buildIndices(data, tail);
  const updated = {};
  for (const key of seriesKeys)
    updated[key] = series[key].filter((bar) =>
      bar.day < dayKey(current.time) && inWindow(bar.last, current.time)
    ).concat(recent.series[key]);
  return { ...result, series: updated, last: current.time };
}

// Repeated actions, product lists and diet combinations dominate the daily file.
// Store them once, preserving full precision and the public JSON export schema.
export function compactIndex(index) {
  const catalog = [], ids = new Map();
  function encode(member) {
    const { profit, volume, score, rareIncome, ...description } = member;
    const key = JSON.stringify(description);
    if (!ids.has(key)) {
      ids.set(key, catalog.length);
      catalog.push(description);
    }
    return [ids.get(key), profit, volume, score, rareIncome];
  }
  const series = {};
  for (const key of seriesKeys)
    series[key] = index.series[key].map(({ members, ...bar }) =>
      ({ ...bar, members: members.map(encode) }));
  return { ...index, series, catalog };
}

export function expandIndex(file) {
  const series = {};
  for (const key of seriesKeys)
    series[key] = file.series[key].map(({ members, ...bar }) => ({
      ...bar,
      members: members.map(([id, profit, volume, score, rareIncome]) => ({
        ...file.catalog[id], profit, volume, score, rareIncome,
      })),
    }));
  return { ...file, series };
}
