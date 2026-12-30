import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../desktop/ui/quota-history.js', import.meta.url), 'utf8');
const sandbox = { module: { exports: {} } };
vm.runInNewContext(source, sandbox);
const { change, drawPath } = sandbox.module.exports;
const step = 600000;
const point = (i, five, week, fiveReset = 5 * step) =>
  ({ at: step * i, five, week, fiveReset, weekReset: 1008 * step });

test('quota history compares remaining percentage points and never treats unavailable values as zero', () => {
  const a = point(1, 72.3, 50), b = point(2, 70.1, 50);
  assert.equal(change(undefined, a, 'five'), '首次记录');
  assert.equal(change(a, b, 'five'), -2.2);
  assert.equal(change(a, b, 'week'), 0);
  assert.equal(change(a, point(2, 0, 50), 'five'), -72.3);
  assert.equal(change(a, point(2, null, 49), 'five'), '暂无读数');
  assert.equal(change(a, point(3, 61, 45), 'week'), '记录中断');
});

test('graph breaks both series on gaps, but only the affected series on reset or missing data', () => {
  const points = [point(1, 45, 82), point(2, 40, 82), point(4, 20, 78), point(5, 99, 75, 35 * step),
    point(6, null, 72, null), point(7, 93, 72, 35 * step)];
  assert.equal(change(points[2], points[3], 'five'), '已重置');
  assert.equal(change(points[2], points[3], 'week'), -3);
  const commands = key => drawPath(points, key, at => at / step).match(/[ML]/g).join('');
  assert.equal(commands('five'), 'MLMMM');
  assert.equal(commands('week'), 'MLMLLL');
  assert.equal(drawPath([], 'week', () => 0), '');
});
