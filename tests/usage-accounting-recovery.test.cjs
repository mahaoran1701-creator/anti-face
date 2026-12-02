const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { UsageLedger } = require('../desktop/usage-ledger.cjs');
const { UsageAnalyticsService } = require('../desktop/usage-service.cjs');
const { TelemetryManager } = require('../desktop/telemetry-sources.cjs');
const { buildUsageHeatmap, compareModelPerformance } = require('../core/usage-analytics.cjs');
const ms = value => Date.parse(value + '+08:00');
async function fixture(t) {
  const tempRoot = path.resolve(os.tmpdir());
  const dir = await fs.mkdtemp(path.join(tempRoot, 'anti-face-accounting-'));
  t.after(async () => {
    if (!path.resolve(dir).startsWith(tempRoot + path.sep)) throw Error('Unexpected fixture path');
    await fs.rm(dir, { recursive: true, force: true });
  });
  return { dir, ledger: new UsageLedger(path.join(dir, 'ledger'), { enabled: true }) };
}
function stats(time, values = {}) {
  return { sessions: { c1: { convo_id: 'c1', model: 'Claude Sonnet 4.6', project: 'test',
    created_at: '2026-11-16 09:00:00', mtime: ms(time) / 1000,
    input_tokens: 100, cached_tokens: 100, output_tokens: 100, thinking_tokens: 0,
    duration_sec: 60, ...values } } };
}

for (const [source, field] of [['input_tokens', 'inputTokens'], ['cached_tokens', 'cachedInputTokens'], ['output_tokens', 'outputTokens']]) {
  test(`recovered ${field} keeps its last valid watermark across restart`, async t => {
    const { dir, ledger } = await fixture(t);
    await ledger.syncStatsCache(stats('2026-11-16T09:05:00'));
    await ledger.syncStatsCache(stats('2026-11-16T09:10:00', { [source]: null }));
    const restarted = new UsageLedger(path.join(dir, 'ledger'), { enabled: true });
    await restarted.syncStatsCache(stats('2026-11-16T09:15:00', { [source]: 160 }));
    await restarted.syncStatsCache(stats('2026-11-16T09:15:00', { [source]: 160 }));
    const written = (await fs.readFile(restarted.ledgerFile, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.equal(written.at(-1)[field], 60); // Verify the writer before read-time legacy correction.
    const { ledgerEntries } = await restarted.loadAll();
    assert.equal(ledgerEntries.reduce((sum, e) => sum + (e[field] ?? 0), 0), 160);
    assert.equal(ledgerEntries.at(-1)[field], 60);
  });
}

test('recovered category uses its own last observed time across midnight', async t => {
  const { ledger } = await fixture(t);
  await ledger.syncStatsCache(stats('2026-11-16T23:50:00'));
  await ledger.syncStatsCache(stats('2026-11-17T00:05:00', { input_tokens: 120, cached_tokens: null }));
  await ledger.syncStatsCache(stats('2026-11-17T00:15:00', { input_tokens: 130, cached_tokens: 160 }));
  const { ledgerEntries } = await ledger.loadAll();
  const recovered = ledgerEntries.at(-1);
  assert.equal(recovered.cachedInputTokens, 60);
  assert.equal(recovered.attribution, 'cross_day_unsplit');
  assert.equal(recovered.dayKey, null);
  assert.equal(recovered.spanStartAt, new Date(ms('2026-11-16T23:50:00')).toISOString());
});

test('rollback after a missing field rebases instead of creating a negative increment', async t => {
  const { ledger } = await fixture(t);
  await ledger.syncStatsCache(stats('2026-11-16T09:05:00'));
  await ledger.syncStatsCache(stats('2026-11-16T09:10:00', { cached_tokens: null }));
  await ledger.syncStatsCache(stats('2026-11-16T09:15:00', { cached_tokens: 20 }));
  await ledger.syncStatsCache(stats('2026-11-16T09:20:00', { cached_tokens: 30 }));
  const { ledgerEntries } = await ledger.loadAll();
  assert.equal(ledgerEntries.at(-2).kind, 'rebase');
  assert.equal(ledgerEntries.at(-1).cachedInputTokens, 10);
});

test('legacy inflated deltas are corrected for reads without rewriting source records', async t => {
  const { ledger } = await fixture(t);
  await ledger.init();
  const entries = [
    { kind: 'baseline', watermarkInput: 100, watermarkCached: 100, watermarkOutput: 10, inputTokens: 100, cachedInputTokens: 100, outputTokens: 10, totalTokens: 210, sourceMtime: ms('2026-11-16T09:05:00') / 1000 },
    { kind: 'increment', watermarkInput: 200, watermarkCached: null, watermarkOutput: 20, inputTokens: 100, cachedInputTokens: null, outputTokens: 10, totalTokens: 110, sourceMtime: ms('2026-11-16T09:10:00') / 1000 },
    { kind: 'increment', watermarkInput: 300, watermarkCached: 160, watermarkOutput: 30, inputTokens: 100, cachedInputTokens: 160, outputTokens: 10, totalTokens: 270, sourceMtime: ms('2026-11-16T09:15:00') / 1000 }
  ].map((entry, i) => ({ schemaVersion: 1, convoId: 'c1', model: 'Claude Sonnet 4.6', provenance: 'real', dedupeKey: `legacy${i}`, ...entry }));
  const raw = entries.map(e => JSON.stringify(e)).join('\n') + '\n';
  await fs.writeFile(ledger.ledgerFile, raw);
  const loaded = await ledger.loadAll();
  assert.equal(loaded.ledgerEntries.at(-1).cachedInputTokens, 60);
  assert.equal(loaded.ledgerEntries.reduce((sum, e) => sum + (e.cachedInputTokens ?? 0), 0), 160);
  assert.equal(await fs.readFile(ledger.ledgerFile, 'utf8'), raw);
});

test('model costs stay unknown when only part of a session category is present', async () => {
  const entries = [
    { inputTokens: 100, cachedInputTokens: 100, outputTokens: 10 },
    { inputTokens: 200, cachedInputTokens: null, outputTokens: 20 }
  ].map((e, i) => ({ kind: 'increment', convoId: 'c1', model: 'Claude Sonnet 4.6', provenance: 'real', occurredAt: '2026-11-16T09:10:00+08:00', durationSec: 20, dedupeKey: `part${i}`, ...e }));
  const service = new UsageAnalyticsService({ historyStorage: { enabled: false }, usageLedger: { loadAll: async () => ({ ledgerEntries: entries }) } });
  const comparison = await service.getModelComparison({ sampleSource: 'sessions' });
  const row = comparison.models[0];
  assert.equal(row.tokens.totalCached, null);
  assert.equal(row.cost.totalCostUsd, null);
  assert.equal(row.cost.unpricedCount, 1);
  assert.equal(row.cost.costPer1mOutputUsd, null);
  assert.ok(row.warnings.some(w => w.includes('分类缺口')));
});

test('a fully unknown task does not disappear from model cost coverage', () => {
  const result = compareModelPerformance([
    { model: 'Claude Sonnet 4.6', inputTokens: 100, cachedInputTokens: 0, outputTokens: 20, provenance: 'real' },
    { model: 'Claude Sonnet 4.6', inputTokens: null, cachedInputTokens: null, outputTokens: null, provenance: 'real' }
  ]);
  assert.equal(result.models[0].cost.pricedCount, 1);
  assert.equal(result.models[0].cost.unpricedCount, 1);
  assert.equal(result.models[0].cost.totalCostUsd, null);
});

test('date-filtered session output has no lifetime duration or speed attached', async t => {
  const { ledger } = await fixture(t);
  await ledger.syncStatsCache(stats('2026-11-16T09:10:00', { output_tokens: 1000, duration_sec: 100 }));
  await ledger.syncStatsCache(stats('2026-11-17T09:10:00', { output_tokens: 1950, duration_sec: 180 }));
  await ledger.syncStatsCache(stats('2026-11-17T09:20:00', { output_tokens: 2000, duration_sec: 200 }));
  const service = new UsageAnalyticsService({ historyStorage: { enabled: true }, usageLedger: ledger });
  const all = await service.getModelComparison({ sampleSource: 'sessions', rangeType: 'all' });
  assert.equal(all.models[0].duration.validCount, 1);
  const today = await service.getModelComparison({ sampleSource: 'sessions', rangeType: 'today', nowMs: ms('2026-11-17T12:00:00') });
  assert.equal(today.models[0].tokens.totalOutput, 50);
  assert.equal(today.models[0].duration.validCount, 0);
  assert.equal(today.models[0].speed.validCount, 0);
  assert.ok(today.models[0].warnings.some(w => w.includes('分段耗时')));
});

test('only fresh, complete unchanged counters create zero-usage evidence', async t => {
  const { ledger } = await fixture(t);
  const first = stats('2026-11-16T09:05:00');
  await ledger.syncStatsCache(first);
  await ledger.syncStatsCache(first);
  assert.equal((await ledger.loadAll()).observations.length, 0);
  await ledger.syncStatsCache(stats('2026-11-16T10:05:00'));
  await ledger.syncStatsCache(stats('2026-11-16T10:06:00'));
  const loaded = await ledger.loadAll();
  assert.equal(loaded.observations.length, 1);
  assert.equal(loaded.observations[0].usageEvidence, 'zero_delta');
  const heatmap = buildUsageHeatmap(loaded.ledgerEntries, loaded.observations, { rangeType: 'today', nowMs: ms('2026-11-16T12:00:00') });
  assert.equal(heatmap.rows[0].cells[10].status, 'observed_zero');
  const legacy = buildUsageHeatmap([], [{ kind: 'observation', dayKey: '2026-11-16', hour: 10, provenance: 'real' }], { rangeType: 'today', nowMs: ms('2026-11-16T12:00:00') });
  assert.equal(legacy.rows[0].cells[10].status, 'no_data');
});

for (const variant of ['missing-file', 'corrupt-file', 'missing-session', 'missing-token-fields']) {
  test(`no zero-usage observation for ${variant}`, async t => {
    const { ledger, dir } = await fixture(t);
    const file = path.join(dir, 'antigravity_stats_cache.json');
    if (variant === 'corrupt-file') await fs.writeFile(file, '{broken');
    if (variant === 'missing-session') await fs.writeFile(file, JSON.stringify({ sessions: {} }));
    if (variant === 'missing-token-fields') await fs.writeFile(file, JSON.stringify({ sessions: { c1: { model: 'Claude Sonnet 4.6' } } }));
    const manager = new TelemetryManager({ appDataDir: dir, historyStorage: { enabled: true }, usageLedger: ledger,
      wallNow: () => ms('2026-11-17T10:05:00'),
      themeService: { status: { state: 'ready' }, listTargets: async () => [{ id: 't1', url: 'https://127.0.0.1/c/c1', isCurrent: true }] } });
    t.after(() => manager.stop());
    await manager.tick();
    const { observations } = await ledger.loadAll();
    assert.equal(observations.length, 0);
  });
}
