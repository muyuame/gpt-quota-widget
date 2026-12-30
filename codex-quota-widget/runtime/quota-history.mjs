import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import path from 'node:path';
import { readJson, writeJson } from './paths.mjs';

const INTERVAL = 10 * 60_000, RETENTION = 30 * 86_400_000;
const LIMIT = RETENTION / INTERVAL;
const slot = at => Math.floor(at / INTERVAL);
const percent = n => Number.isFinite(n) && n >= 0 && n <= 100;

// The quota service's auth stamp changes on token renewal. Only a stable,
// pseudonymous subscription ID may associate observations across restarts.
function accountKey(codexHome) {
  try {
    const file = path.join(codexHome, 'auth.json');
    if (statSync(file).size > 1024 * 1024) return null;
    const auth = readJson(file, null), id = auth?.tokens?.account_id;
    if (auth?.auth_mode && auth.auth_mode !== 'chatgpt') return null;
    if (typeof id === 'string' && id.trim()) return createHash('sha256').update(id.trim()).digest('hex');
  } catch { /* Missing or unreadable login state must never select a previous account. */ }
  return null;
}

function observation(data, now) {
  const at = data?.observedAt;
  if (!data?.available || data.stale || !Array.isArray(data.windows) ||
    !Number.isSafeInteger(at) || at > now || slot(at) !== slot(now)) return null;
  const point = { at, five: null, week: null, fiveReset: null, weekReset: null };
  for (const w of data.windows) {
    const key = w?.windowDurationMins === 300 ? 'five' : w?.windowDurationMins === 10080 ? 'week' : null;
    if (!key || w.limitId !== 'codex' || w.stale || (w.observedAt ?? at) !== at) continue;
    if (w.resetsAt != null && (!Number.isFinite(w.resetsAt) || w.resetsAt <= now)) continue;
    const remaining = w.remainingPercent ?? (Number.isFinite(w.usedPercent) ? Math.max(0, 100 - w.usedPercent) : null);
    if (!percent(remaining)) continue;
    point[key] = remaining;
    point[key + 'Reset'] = w.resetsAt ?? null;
  }
  return point.five == null && point.week == null ? null : point;
}

export function createQuotaHistory({ dataDir, codexHome, quota, enabled, clock = Date.now }) {
  const file = path.join(dataDir, 'quota-history.json');
  let accounts, dirty = false, closed = false, pending = null, retry = null, lastAccount = null;

  function save() {
    if (!dirty) return;
    try {
      writeJson(file, { version: 1, accounts });
      dirty = false;
    } catch { /* Keep in memory and retry the atomic write on the next tick. */ }
  }

  function maintain(now) {
    if (!accounts) {
      const doc = readJson(file, { version: 1, accounts: {} });
      if (doc?.version !== 1 || !doc.accounts || typeof doc.accounts !== 'object' || Array.isArray(doc.accounts)) throw Error('history');
      const loaded = {};
      for (const [id, rows] of Object.entries(doc.accounts)) {
        if (!/^[a-f0-9]{64}$/.test(id) || !Array.isArray(rows)) throw Error('history');
        const unique = new Map();
        for (const row of rows) {
          const { at, five, week, fiveReset, weekReset } = row ?? {};
          if (!Number.isSafeInteger(at) || ![five, week].every(n => n === null || percent(n)) ||
            (five === null && week === null) || ![fiveReset, weekReset].every(n => n === null || Number.isFinite(n))) continue;
          unique.set(slot(at), { at, five, week, fiveReset, weekReset });
        }
        loaded[id] = [...unique.values()].sort((a, b) => a.at - b.at);
        if (unique.size !== rows.length) dirty = true;
      }
      accounts = loaded;
    }
    // Prune inactive accounts too, even while offline or in API mode.
    const cutoff = now - RETENTION;
    for (const [id, rows] of Object.entries(accounts)) {
      if (rows.length <= LIMIT && rows[0]?.at > cutoff && rows.at(-1).at <= now) continue;
      const keep = rows.filter(p => p.at > cutoff && p.at <= now).slice(-LIMIT);
      if (keep.length) accounts[id] = keep;
      else delete accounts[id];
      dirty = true;
    }
    save();
  }

  async function sample() {
    const now = clock();
    maintain(now);
    const id = enabled() && accountKey(codexHome);
    const unchanged = id === lastAccount;
    lastAccount = id;
    if (!id) return;
    const previous = accounts[id]?.at(-1);
    if (previous && slot(previous.at) === slot(now)) return;
    const stamp = quota.identity?.();
    let point;
    try {
      // A cached observation from the previous slot would shift the chart.
      point = unchanged && observation(quota.peek?.(), now);
      if (!point && retry?.id === id && now < retry.after) return;
      if (!point) point = observation(await quota.get({ force: true }), clock());
    } catch { /* An unavailable RPC leaves a gap. */ }
    if (closed || !enabled() || accountKey(codexHome) !== id || quota.identity?.() !== stamp) return;
    retry = point ? null : { id, after: clock() + 120_000 };
    if (!point) return;
    const rows = accounts[id] ??= [];
    rows.push(point);
    dirty = true;
    maintain(clock());
  }

  function tick() {
    if (closed) return Promise.resolve();
    return pending ??= sample().catch(() => {}).finally(() => { pending = null; });
  }
  function read() {
    if (closed || !enabled()) return { points: [] };
    const id = accountKey(codexHome);
    if (!id) return { points: [], message: '无法识别当前订阅账号，已暂停记录。' };
    try { maintain(clock()); }
    catch { return { points: [], message: '无法读取本地额度记录。' }; }
    const points = accounts[id] ?? [];
    if (dirty) return { points, message: '额度记录暂时无法保存，将自动重试。' };
    if (retry?.id === id) return { points, message: '暂未读到最新额度，将自动重试。' };
    return { points };
  }
  return { tick, read, close() { closed = true; } };
}
