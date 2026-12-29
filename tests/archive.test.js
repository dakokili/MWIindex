import test from "node:test";
import assert from "node:assert/strict";
import data from "../data/milkonomy.json" with { type: "json" };
import snapshots from "./fixtures/official-snapshots.json" with { type: "json" };
import { pack, unpack, validateIndex, compactIndex, expandIndex, defaultResult } from "../src/archive.js";
import { dayKey, buildIndices } from "../src/indices.js";
import { requiredItems } from "../src/data.js";

const items = requiredItems(data);
const last = snapshots.at(-1).time;
const index = {
  format: 1,
  level: 105,
  months: [dayKey(last).slice(0, 7)],
  first: snapshots[0].time,
  last,
  count: snapshots.length,
  source: data.source,
  series: (await buildIndices(data, snapshots)).series,
  tail: pack(snapshots.filter((s) => dayKey(s.time) === dayKey(last)), items),
};

test("monthly quotes and compact daily members survive a JSON round trip", () => {
  const file = JSON.parse(JSON.stringify(compactIndex(index)));
  assert.deepEqual(validateIndex(expandIndex(file), data).series, index.series);
  assert.throws(() => validateIndex({ ...index, level: 100 }, data));
  assert.throws(() => validateIndex({ ...index, months: ["../bad"] }, data));
  const sparse = [{ time: last, prices: { x: { ask: 1, bid: null, volume: 0, average: null } } }];
  assert.deepEqual(unpack(pack(sparse, ["x", "y"])), sparse);
});

test("tail replacement matches full recomputation within a day and across midnight", async () => {
  const current = snapshots.at(-1);
  assert.deepEqual((await defaultResult(index, data, current)).series, index.series);
  for (const offset of [1, 86400]) {
    const next = { ...snapshots[0], time: last + offset };
    const expected = await buildIndices(data, [...snapshots, next]);
    const result = await defaultResult(index, data, next);
    assert.deepEqual(result.series, expected.series);
  }
});
