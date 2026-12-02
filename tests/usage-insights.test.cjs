const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeUsage, estimateCost, isPresetExpired, recordSample, sampleSummary } = require('../core/usage-insights.cjs');
const rates = { input: 3, cached: 0.3, output: 15 };

test('usage: cached input is separate and reasoning is not charged twice', () => {
  const m = { inputTokens: 1e6, cachedInputTokens: 2e6, outputTokens: 1e6, reasoningTokens: 4e5 };
  const usage = normalizeUsage(m), cost = estimateCost(m, rates);
  assert.equal(usage.total, 4e6);
  assert.equal(usage.visible, 6e5);
  assert.equal(usage.reasoningPercent, 40);
  assert.equal(cost.total, 18.6);
  assert.equal(cost.savings, 5.4);
  assert.equal(cost.withoutCache, 24);
  assert.deepEqual(cost.costs, { input: 3, cached: 0.6, output: 15 });
});
test('usage: unknown usage and prices never become a free or complete estimate', () => {
  const c = estimateCost({ inputTokens: 1e6, cachedInputTokens: null, outputTokens: 1e6 }, rates);
  assert.equal(c.total, null);
  assert.equal(c.subtotal, 18);
  assert.deepEqual(c.missing, ['cached']);
  assert.equal(estimateCost({}, rates).subtotal, null);
  assert.equal(estimateCost({ inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 }, {}).total, 0);
  assert.equal(estimateCost({ inputTokens: 100, cachedInputTokens: 0, outputTokens: 0 }, {}).total, null);
});
test('usage: invalid values, inconsistent reasoning and zero denominators stay unknown', () => {
  const u = normalizeUsage({ inputTokens: -1, cachedInputTokens: 0, outputTokens: 10, reasoningTokens: 11 });
  assert.equal(u.total, null);
  assert.equal(u.visible, null);
  assert.equal(u.invalidReasoning, true);
  assert.equal(normalizeUsage({ outputTokens: 10 }).visible, null);
  assert.equal(normalizeUsage({ inputTokens: 0, cachedInputTokens: 0 }).cachePercent, null);
  for (const bad of [NaN, Infinity, -1, '100', Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(normalizeUsage({ inputTokens: bad }).input, null);
  }
});
test('usage: premium cache rates show a negative saving instead of inventing a discount', () => {
  const c = estimateCost({ inputTokens: 0, cachedInputTokens: 1e6, outputTokens: 0 }, { input: 1, cached: 2, output: 3 });
  assert.equal(c.savings, -1);
  assert.equal(c.total, 2);
  assert.equal(c.withoutCache, 1);
});
test('pricing promotions expire at the published Taiwan calendar date', () => {
  const p = { validThrough: '2026-11-30' };
  assert.equal(isPresetExpired(p, new Date('2026-11-30T23:59:59+08:00')), false);
  assert.equal(isPresetExpired(p, new Date('2026-12-01T00:00:00+08:00')), true);
  assert.equal(isPresetExpired({}), false);
});
test('usage: extreme custom input cannot leak infinity or unsafe token sums', () => {
  assert.equal(normalizeUsage({ inputTokens: Number.MAX_SAFE_INTEGER, cachedInputTokens: 1, outputTokens: 0 }).totalInput, null);
  const cost = estimateCost({ inputTokens: Number.MAX_SAFE_INTEGER, cachedInputTokens: 0, outputTokens: 0 }, { input: 1e308, cached: 0, output: 0 });
  assert.equal(cost.total, null);
  assert.equal(cost.costs.input, null);
  assert.equal(JSON.stringify(cost).includes('Infinity'), false);
});
test('sampling: repeated snapshots do not accumulate billing or duplicate data', () => {
  let samples = recordSample([], { scope: 'A', time: 1000, output: 100 });
  const same = recordSample(samples, { scope: 'A', time: 1000, output: 100 });
  assert.strictEqual(samples, same);
  samples = recordSample(samples, { scope: 'A', time: 3000, output: 120 });
  samples = recordSample(samples, { scope: 'A', time: 4000, output: 120 });
  const summary = sampleSummary(samples);
  assert.equal(summary.delta, 20);
  assert.equal(summary.average, 20 / 3);
  assert.equal(summary.peak, 10);
  assert.deepEqual(summary.intervals.map(x => x.speed), [10, 0]);
});
test('sampling: source changes and counter/time rollback reset rather than fabricate spikes', () => {
  const old = [{ scope: 'A', time: 2000, output: 100 }];
  for (const next of [{ scope: 'B', time: 3000, output: 500 }, { scope: 'A', time: 3000, output: 10 }, { scope: 'A', time: 1000, output: 110 }]) {
    assert.deepEqual(recordSample(old, next), [next]);
  }
  assert.deepEqual(sampleSummary(old), { intervals: [], delta: null, average: null, peak: null });
  let samples = [];
  for (let i = 0; i < 200; i++) samples = recordSample(samples, { scope: 'A', time: i, output: i });
  assert.equal(samples.length, 60);
  assert.equal(samples[0].time, 140);
});
