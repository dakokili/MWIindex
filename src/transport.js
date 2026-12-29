import {
  CURRENT_URL,
  MANIFEST_URL,
  requiredItems,
  validateManifest,
  shardUrl,
  normalizeShards,
  normalizeCurrent,
  mergeSnapshots,
  mapLimit,
} from "./data.js";
import { DAY, dayKey } from "./indices.js";
import { defaultResult, expandIndex, validateIndex, inWindow, unpack } from "./archive.js";
// History shards contain the entire retention window, not an append-only delta.
// Check them less often than the small current snapshot; manual refresh bypasses
// these timers but still reuses shards whose manifest metadata has not changed.
export const HISTORY_CHECK_INTERVAL = 6 * 60 * 60 * 1000;
export const CURRENT_CHECK_INTERVAL = 5 * 60 * 1000;
function isFresh(checkedAt, now, interval) {
  return (
    Number.isFinite(checkedAt) && now >= checkedAt && now - checkedAt < interval
  );
}
function validShard(payload, id) {
  return (
    payload?.itemHrid === id &&
    Number(payload.variant) === 0 &&
    Array.isArray(payload.rows)
  );
}
function request(url, attempt = 0) {
  return new Promise((resolve, reject) => {
    GM_xmlhttpRequest({
      method: "GET",
      url,
      anonymous: true,
      timeout: 25000,
      responseType: "text",
      onload: (r) => {
        if (r.status >= 200 && r.status < 300) {
          try {
            resolve(JSON.parse(r.responseText));
          } catch {
            reject(new Error("数据不是有效 JSON"));
          }
        } else reject(new Error(`HTTP ${r.status}`));
      },
      onerror: () => reject(new Error("网络连接失败")),
      ontimeout: () => reject(new Error("请求超时")),
    });
  }).catch(async (e) => {
    if (attempt < 1) {
      await new Promise((r) => setTimeout(r, 600));
      return request(url, attempt + 1);
    }
    throw e;
  });
}
// v1.3.x stored redundant copies of the full history on the game origin.
// Keep access read-only until the user explicitly clears this script's database.
const legacyDB = "mwi-profit-indices";
async function readLegacy(query, fallback) {
  if (typeof indexedDB.databases === "function") {
    const databases = await indexedDB.databases().catch(() => null);
    if (databases && !databases.some((db) => db.name === legacyDB)) return fallback;
  }
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(legacyDB);
    r.onupgradeneeded = () => r.transaction.abort();
    r.onerror = () => resolve(fallback);
    r.onsuccess = () => {
      const db = r.result;
      try {
        const tx = db.transaction("cache");
        const result = query(tx.objectStore("cache"));
        tx.oncomplete = () => resolve(result() ?? fallback);
        tx.onabort = () => reject(tx.error);
      } catch (e) {
        reject(e);
      } finally {
        db.close();
      }
    };
  });
}
export function legacySnapshots() {
  return readLegacy((store) => {
    const req = store.get("snapshots");
    return () => req.result;
  }, []);
}

// Read only keys on page load, including unfinished downloads without a merged history.
export async function legacyKeys() {
  const keys = await readLegacy((store) => {
    const req = store.getAllKeys();
    return () => req.result;
  }, []);
  return keys.filter((key) =>
    key === "snapshots" || key === "current" || String(key).startsWith("shard:"),
  );
}

export async function legacyBackup() {
  const snapshots = await legacySnapshots();
  if (snapshots.length) return snapshots;
  // Recover partial downloads in their original format, even without a manifest.
  const keys = (await legacyKeys()).filter((key) => key !== "snapshots");
  if (!keys.length) return [];
  return readLegacy((store) => {
    const records = keys.map((key) => store.get(key));
    return () => records.flatMap(({ result }, i) =>
      result === undefined ? [] : [{ key: keys[i], value: result }],
    );
  }, []);
}

export function clearLegacy() {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(legacyDB);
    r.onupgradeneeded = () => r.transaction.abort();
    r.onerror = () => reject(r.error);
    r.onsuccess = () => {
      const db = r.result;
      try {
        const tx = db.transaction("cache", "readwrite");
        tx.objectStore("cache").clear();
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
      } catch (e) {
        reject(e);
      } finally {
        db.close();
      }
    };
  });
}

// Fallback only. The script supplies an in-memory Map, never game storage.
export async function loadHistory(
  data,
  options,
  { cache, model, progress = () => {}, force = false, now = Date.now() } = {},
) {
  const warnings = [];
  const safeGet = async (key) => {
    try {
      return await cache?.get(key);
    } catch {
      return undefined;
    }
  };
  const safeSet = async (key, value) => {
    try {
      await cache?.set(key, value);
    } catch {
      warnings.push("本地缓存不可写；本次数据仍可显示");
    }
  };
  const storedSnapshots = await safeGet("snapshots");
  const previous = Array.isArray(storedSnapshots) ? storedSnapshots : [];
  const needed = requiredItems(data, options, model);
  let manifest, cachedManifest;
  try {
    cachedManifest = validateManifest(await safeGet("manifest"));
  } catch {
    // Missing or invalid caches are fetched again, including legacy installations.
  }
  if (
    !force &&
    cachedManifest &&
    needed.every((id) => cachedManifest.items[id]?.variants?.["0"]) &&
    isFresh(cachedManifest.checkedAt, now, HISTORY_CHECK_INTERVAL)
  ) {
    manifest = cachedManifest;
  } else {
    try {
      progress("检查历史行情更新…");
      manifest = validateManifest(await request(MANIFEST_URL));
      // Store the check time with the manifest in one transaction. An interrupted
      // write must never mark an older manifest as freshly checked.
      await safeSet("manifest", { ...manifest, checkedAt: now });
    } catch (e) {
      manifest = cachedManifest;
      warnings.push(`历史目录更新失败：${e.message}`);
      if (!manifest) {
        if (previous.length)
          return { snapshots: previous, warnings, offline: true };
        throw new Error("历史数据源不可用，且没有本地缓存。请稍后重试。");
      }
    }
  }
  let done = 0;
  const shards = await mapLimit(needed, 4, async (id) => {
    const entry = manifest.items[id]?.variants?.["0"];
    if (!entry) {
      warnings.push(`历史缺少 ${data.items[id]?.zh || id}`);
      return null;
    }
    const key = "shard:" + id,
      cached = await safeGet(key);
    if (
      validShard(cached?.data, id) &&
      cached?.updated === entry.latestTime &&
      cached?.rows === entry.rows &&
      (cached.path === undefined || cached.path === entry.path) &&
      (cached.retention === undefined ||
        cached.retention === (entry.hourlyRetentionDays ?? 60))
    ) {
      progress(`读取行情 ${++done}/${needed.length}`);
      return cached.data;
    }
    try {
      const payload = await request(shardUrl(entry.path));
      if (!validShard(payload, id)) throw new Error("返回物品不匹配");
      // Keep only raw rows in the per-item cache; accumulated raw snapshots are stored separately.
      const cutoff =
        manifest.latestSnapshot.timestamp -
        (entry.hourlyRetentionDays ?? 60) * DAY;
      const trimmed = {
        ...payload,
        rows: payload.rows.filter((r) => r.time >= cutoff),
      };
      await safeSet(key, {
        updated: entry.latestTime,
        rows: entry.rows,
        path: entry.path,
        retention: entry.hourlyRetentionDays ?? 60,
        data: trimmed,
      });
      return trimmed;
    } catch (e) {
      warnings.push(`${data.items[id]?.zh || id} 下载失败：${e.message}`);
      return validShard(cached?.data, id) ? cached.data : null;
    } finally {
      progress(`下载行情 ${++done}/${needed.length}`);
    }
  });
  let snapshots = normalizeShards(shards.filter(Boolean), manifest);
  const cachedCurrent = await safeGet("current");
  let current;
  try {
    current = normalizeCurrent(cachedCurrent?.data, needed);
  } catch {
    // A corrupt or missing snapshot should not suppress the next request.
  }
  try {
    if (
      force ||
      !current ||
      !isFresh(cachedCurrent?.checkedAt, now, CURRENT_CHECK_INTERVAL)
    ) {
      progress("更新最新行情…");
      const payload = await request(CURRENT_URL);
      current = normalizeCurrent(payload, needed);
      // Keep all items so changing player configuration can reuse this snapshot.
      await safeSet("current", { checkedAt: now, data: payload });
    }
  } catch (e) {
    warnings.push(`最新快照读取失败：${e.message}`);
  }
  snapshots = mergeSnapshots(previous, snapshots, current ? [current] : []).filter(
    (s) =>
      s.time >=
      Math.max(manifest.latestSnapshot.timestamp, now / 1000) - 400 * DAY,
  );
  if (!snapshots.length)
    throw new Error(
      "没有可用的日内行情。上游只有每日中位数时不会生成虚假 K 线。",
    );
  await safeSet("snapshots", snapshots);
  const last = snapshots.at(-1).time;
  if (now / 1000 - last > 12 * 3600)
    warnings.push("最新行情超过 12 小时未更新，请注意数据日期");
  return {
    snapshots,
    warnings: [...new Set(warnings)],
    manifestTime: manifest.latestSnapshot.timestamp,
  };
}

export const ARCHIVE_URL = "https://raw.githubusercontent.com/dakokili/MWIindex/market-data/";
const INDEX_INTERVAL = 3600 * 1000;

export function marketReader(data) {
  const memory = new Map();
  // Script manager storage is separate from the game's quota. Never persist
  // player settings, calculated player results, or the monthly price files.
  function read(key) {
    if (!memory.has(key)) {
      try {
        memory.set(key, JSON.parse(GM_getValue(key, "null")));
      } catch {
        return null;
      }
    }
    return memory.get(key);
  }
  function save(key, value, warnings) {
    memory.set(key, value);
    try {
      GM_setValue(key, JSON.stringify(value));
    } catch {
      warnings.push("脚本缓存不可写，当前页面仍可使用");
    }
  }
  const fallback = new Map();
  const monthly = new Map();
  return async function load(options, force, progress, now = Date.now()) {
    const warnings = [];
    let index, current;
    const cached = read("dailyIndex");
    try {
      index = validateIndex(expandIndex(cached.value), data);
    } catch {
      // Older rules must not be combined with the new formula.
    }
    if (force || !index || !isFresh(cached.checkedAt, now, INDEX_INTERVAL)) {
      progress("读取仓库日线…");
      try {
        const version = index && await request(ARCHIVE_URL + "version.json");
        if (index && version.revision === index.revision) {
          save("dailyIndex", { value: cached.value, checkedAt: now }, warnings);
        } else {
          const file = await request(ARCHIVE_URL + "index.json");
          const fresh = validateIndex(expandIndex(file), data);
          if (index && fresh.last < index.last) throw new Error("归档日期回退");
          if (version && fresh.revision !== version.revision) throw new Error("归档正在同步，请稍后刷新");
          index = fresh;
          save("dailyIndex", { value: file, checkedAt: now }, warnings);
        }
      } catch (e) {
        warnings.push("仓库日线读取失败，使用备用数据：" + e.message);
      }
    }
    const useFallback = async () => {
      progress("读取备用行情…");
      if (!fallback.has("snapshots"))
        fallback.set("snapshots", await legacySnapshots().catch(() => []));
      const history = await loadHistory(data, options, { cache: fallback, force, progress, now });
      return { ...history, warnings: [...warnings, ...history.warnings] };
    };
    if (!index) return useFallback();
    const quote = read("latestQuote");
    const items = index.tail.items;
    try {
      current = normalizeCurrent(quote?.value, items);
    } catch {
      // Request a replacement.
    }
    if (force || !current || !isFresh(quote.checkedAt, now, CURRENT_CHECK_INTERVAL)) {
      progress("检查最新报价…");
      try {
        const value = await request(CURRENT_URL);
        const next = normalizeCurrent(value, items);
        if (!Object.keys(next.prices).length) throw new Error("最新报价为空");
        if (!current || next.time >= current.time) {
          current = next;
          save("latestQuote", { value, checkedAt: now }, warnings);
        }
      } catch (e) {
        warnings.push("最新快照读取失败：" + e.message);
      }
    }
    const last = Math.max(index.last, current?.time || 0);
    if (now / 1000 - last > 43200) warnings.push("最新行情超过 12 小时未更新，请注意数据日期");
    if (last - index.last > 21600) warnings.push("仓库归档落后最新报价超过 6 小时，中间可能缺少行情");
    const meta = { manifestTime: index.last, warnings };
    if (!options.profile) {
      progress("载入默认指数，核对最新交易日…");
      return {
        ...meta,
        count: index.count + Number(last > index.last),
        result: await defaultResult(index, data, current),
      };
    }
    progress("读取玩家模式所需的月度行情…");
    try {
      const lists = await mapLimit(index.months, 3, async (month) => {
        const entry = monthly.get(month);
        if (!force && entry?.revision === index.revision) return entry.rows;
        const rows = unpack(await request(ARCHIVE_URL + month + ".json"));
        if (rows.some((s) => !dayKey(s.time).startsWith(month))) throw new Error("月份不匹配");
        monthly.set(month, { revision: index.revision, rows });
        return rows;
      });
      const snapshots = mergeSnapshots(...lists, unpack(index.tail), last > index.last ? [current] : [])
        .filter((s) => s.time <= last && inWindow(s.time, last));
      return { ...meta, snapshots };
    } catch (e) {
      warnings.push("月度行情不可用：" + e.message);
      return useFallback();
    }
  };
}
