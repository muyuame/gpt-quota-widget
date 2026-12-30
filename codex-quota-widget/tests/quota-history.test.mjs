import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeRateLimits } from '../runtime/codex-quota.mjs';
import { createQuotaHistory } from '../runtime/quota-history.mjs';

const minute = 60_000, day = 1440 * minute, start = Date.UTC(2026, 5, 1);
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-history-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const auth = path.join(dir, 'auth.json');
  const f = {
    now: start, calls: 0, active: true, stamp: 0, file: path.join(dir, 'quota-history.json'),
    login(id, mode = 'chatgpt') {
      f.stamp++;
      fs.writeFileSync(auth, JSON.stringify({ auth_mode: mode, tokens: { account_id: id, access_token: 'private-' + f.stamp } }));
    },
    snapshot(used = 20) {
      return normalizeRateLimits({ rateLimits: {
        primary: { usedPercent: used, windowDurationMins: 300, resetsAt: (f.now + 60 * minute) / 1000 },
        secondary: { usedPercent: 0, windowDurationMins: 10080 },
      } }, f.now);
    },
    get: () => f.snapshot(),
    open: () => createQuotaHistory({
      dataDir: dir, codexHome: dir, clock: () => f.now, enabled: () => f.active,
      quota: {
        identity: () => f.stamp, peek: () => f.cache,
        get(options) { f.calls++; f.options = options; return f.get(); },
      },
    }),
  };
  f.login('first-account');
  return f;
}

test('startup, concurrent ticks, restart and ten-minute slots share one observation per slot', async t => {
  const f = fixture(t);
  f.now += minute;
  let h = f.open();
  await Promise.all([h.tick(), h.tick()]);
  assert.equal(f.calls, 1);
  assert.deepEqual(h.read().points, [{ at: f.now, five: 80, week: 100, fiveReset: f.now + 60 * minute, weekReset: null }]);
  h.close();
  h = f.open();
  for (let i = 2; i < 10; i++) { f.now = start + i * minute; await h.tick(); }
  assert.equal(f.calls, 1);
  f.now = start + 10 * minute - 100;
  f.cache = f.snapshot(55);
  f.now += 100;
  await h.tick();
  assert.equal(f.calls, 2);
  assert.equal(f.options.force, true);
  f.now += 10 * minute;
  f.cache = f.snapshot(100);
  await h.tick();
  assert.equal(f.calls, 2);
  assert.deepEqual(h.read().points.map(p => p.five), [80, 80, 0]);
});

test('offline, stale and unrelated quota leave gaps and retry with backoff', async t => {
  const f = fixture(t), h = f.open();
  f.get = () => { throw Error('private diagnostic'); };
  await h.tick();
  f.now += minute;
  await h.tick();
  assert.equal(f.calls, 1);
  assert.doesNotMatch(h.read().message, /private/);
  f.get = () => {
    const data = f.snapshot();
    data.windows[0].stale = true;
    data.windows[1].limitId = 'codex_other';
    return data;
  };
  f.now += minute;
  await h.tick();
  assert.equal(f.calls, 2);
  assert.deepEqual(h.read().points, []);
  f.now += 2 * minute;
  f.get = () => {
    const data = f.snapshot();
    data.windows[0].resetsAt = f.now;
    return data;
  };
  await h.tick();
  assert.deepEqual(h.read().points, [{ at: f.now, five: null, week: 100, fiveReset: null, weekReset: null }]);
  f.now += day;
  f.get = () => f.snapshot(80);
  await h.tick();
  assert.equal(h.read().points.length, 2);
});

test('token rotation preserves account history and unknown accounts never receive it', async t => {
  const f = fixture(t), h = f.open();
  await h.tick();
  for (const [id, mode] of [['first-account', 'apikey'], [''], [undefined], ['second-account']]) {
    f.login(id, mode);
    assert.deepEqual(h.read().points, []);
    f.get = () => f.snapshot(70);
    await h.tick();
  }
  assert.equal(f.calls, 2);
  assert.equal(h.read().points[0].five, 30);
  f.login('first-account');
  await h.tick();
  assert.equal(f.calls, 2);
  assert.equal(h.read().points[0].five, 80);
  assert.doesNotMatch(fs.readFileSync(f.file, 'utf8'), /first-account|second-account|private-|access_token/);
  assert.doesNotMatch(JSON.stringify(h.read()), /[a-f0-9]{64}/);
});

test('a new cache entry can fill an offline gap without another RPC', async t => {
  const f = fixture(t), h = f.open();
  const old = f.snapshot(30);
  f.now += 10 * minute;
  f.get = () => old;
  await h.tick();
  assert.deepEqual(h.read().points, []);
  f.now += minute;
  f.cache = f.snapshot(40);
  await h.tick();
  assert.equal(f.calls, 1);
  assert.equal(h.read().points[0].five, 60);
  assert.equal(h.read().message, undefined);
});

test('pending results are discarded on account change, disabling and close', async t => {
  const f = fixture(t), h = f.open();
  for (const change of [() => f.login('second-account'), () => { f.active = false; }, () => h.close()]) {
    f.active = true;
    const pending = Promise.withResolvers();
    f.get = () => pending.promise;
    const sampling = h.tick();
    change();
    pending.resolve(f.snapshot());
    await sampling;
    assert.equal(fs.existsSync(f.file), false);
  }
  await h.tick();
  assert.equal(f.calls, 3);
});

test('thirty-day expiry cleans every account on disk even if sampling is disabled', async t => {
  const f = fixture(t), h = f.open();
  await h.tick();
  f.login('second-account');
  await h.tick();
  f.now += 10 * minute;
  await h.tick();
  f.now = start + 30 * day;
  f.active = false;
  await h.tick();
  assert.equal(f.calls, 3);
  const rows = Object.values(JSON.parse(fs.readFileSync(f.file, 'utf8')).accounts);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].map(p => p.at), [start + 10 * minute]);
  f.active = true;
  f.now += 10 * minute;
  assert.deepEqual(h.read().points, []);
});

test('loads at most 4320 observations per account in chronological order', async t => {
  const f = fixture(t), h = f.open();
  await h.tick();
  h.close();
  const file = JSON.parse(fs.readFileSync(f.file, 'utf8'));
  const rows = Object.values(file.accounts)[0];
  rows[0].at += 5000; // 4321 distinct slots can overlap a rolling 30-day period.
  for (let i = 1; i <= 4320; i++) rows.push({ ...rows[0], at: start + i * 10 * minute });
  rows.reverse();
  fs.writeFileSync(f.file, JSON.stringify(file));
  f.now = start + 30 * day;
  const points = f.open().read().points;
  assert.equal(points.length, 4320);
  assert.equal(points[0].at, start + 10 * minute);
  assert.equal(points.at(-1).at, f.now);
});

test('corrupt local files do not block the widget or overwrite an unreadable history', async t => {
  const f = fixture(t), h = f.open();
  fs.writeFileSync(f.file, '{');
  await h.tick();
  assert.match(h.read().message, /无法读取/);
  assert.equal(fs.readFileSync(f.file, 'utf8'), '{');
  fs.unlinkSync(f.file);
  await h.tick();
  assert.equal(h.read().points.length, 1);
});
