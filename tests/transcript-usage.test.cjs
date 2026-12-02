const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { summarizeTranscriptUsage } = require('../desktop/transcript-usage.cjs');
const { TelemetryManager } = require('../desktop/telemetry-sources.cjs');
const { UsageLedger } = require('../desktop/usage-ledger.cjs');
const { HistoryStorage } = require('../desktop/history-storage.cjs');
const { UsageAnalyticsService } = require('../desktop/usage-service.cjs');
const events = () => [
  { type: 'USER_INPUT', step_index: 0, created_at: '2026-11-17T07:01:03Z' },
  { type: 'PLANNER_RESPONSE', step_index: 1, status: 'DONE', created_at: '2026-11-17T07:01:03Z', input_tokens: 13500, cache_read_tokens: 0, output_tokens: 28 }
];
async function fixture(t, enabled = true) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'anti-face-transcript-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const log = path.join(dir, 'brain/c1/.system_generated/logs/transcript.jsonl');
  await fs.mkdir(path.dirname(log), { recursive: true });
  await fs.writeFile(log, events().map(e => JSON.stringify(e)).join('\n') + '\n');
  const history = new HistoryStorage(path.join(dir, 'history'), { enabled });
  const ledger = new UsageLedger(path.join(dir, 'ledger'), { enabled });
  let runStatus = 'CASCADE_RUN_STATUS_RUNNING';
  const manager = new TelemetryManager({ appDataDir: dir, historyStorage: history, usageLedger: ledger,
    wallNow: () => Date.parse('2026-11-17T07:02:00Z'),
    readRunSummary: () => ({ status: runStatus, notFullyIdle: false, killed: false, stepCount: 2 }),
    readCdpUiState: () => null,
    themeService: { status: { state: 'unsupported' }, listTargets: async () => [{ id: 'w', url: 'https://127.0.0.1/c/c1' }] }
  });
  t.after(() => manager.stop());
  const service = new UsageAnalyticsService({ historyStorage: history, usageLedger: ledger, telemetryManager: manager });
  return { dir, log, history, ledger, manager, service, idle: () => { runStatus = 'CASCADE_RUN_STATUS_IDLE'; } };
}
test('live log counters reach all three dashboards, heatmap and history exactly once', async t => {
  const f = await fixture(t);
  await f.manager.tick(); f.idle(); await f.manager.tick(); await f.manager.tick();
  for (const rangeType of ['today', 'week', 'month']) {
    const d = await f.service.getDashboard({ rangeType, nowMs: Date.parse('2026-11-17T07:02:00Z') });
    assert.equal(d.summary.totalTokens, 13528);
    assert.equal(d.summary.reliableRequests, null);
    assert.equal(d.summary.costUsd, null);
  }
  const h = await f.service.getHeatmap({ rangeType: 'today', nowMs: Date.parse('2026-11-17T07:02:00Z') });
  assert.equal(h.rows[0].cells[15].totalTokens, 13528);
  assert.equal(h.rows[0].cells[14].status, 'no_data');
  const records = (await f.history.loadAllValidRecords()).records;
  assert.equal(records.length, 1);
  assert.equal(records[0].status, 'completed');
  assert.equal(records[0].terminalEvidence, 'verified');
  assert.equal(records[0].averageSpeedToks, null); // second-resolution timestamps cannot prove a speed
  assert.equal(f.manager.getState().taskState.unavailableReason, null);
  assert.equal(f.manager.getState().metrics.contextCapacity.currentRequest.contextTokens, 13500);
  const all = await f.ledger.loadAll();
  assert.equal(all.ledgerEntries.length, 1);
  assert.equal(all.ledgerEntries[0].source, 'antigravity_transcript');
});
test('restart and native-cache handoff keep a single shared cumulative watermark', async t => {
  const f = await fixture(t); await f.manager.tick();
  const restarted = new UsageLedger(f.ledger.baseDir, { enabled: true });
  await restarted.syncStatsCache({ sessions: { c1: summarizeTranscriptUsage(events(), 'c1') } }, { source: 'antigravity_transcript' });
  await restarted.syncStatsCache({ sessions: { c1: { ...summarizeTranscriptUsage(events(), 'c1'), model: 'native', input_tokens: 13600, output_tokens: 40, mtime: Date.parse('2026-11-17T07:03:00Z') / 1000 } } });
  const entries = (await restarted.loadAll()).ledgerEntries;
  assert.equal(entries.reduce((sum, e) => sum + e.totalTokens, 0), 13640);
  assert.equal(entries.length, 2);
});
test('a native cache entry takes precedence over transcript counters', async t => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.dir, 'antigravity_stats_cache.json'), JSON.stringify({ sessions: { c1: { ...summarizeTranscriptUsage(events(), 'c1'), input_tokens: 10, output_tokens: 2, model: 'native' } } }));
  const state = await f.manager.tick();
  assert.equal(state.metrics.inputTokens, 10);
  const entries = (await f.ledger.loadAll()).ledgerEntries;
  assert.equal(entries.length, 1);
  assert.equal(entries[0].source, 'antigravity_stats_cache');
});
test('missing/corrupt usage stays unknown and pending input creates no zero observation', async t => {
  const e = events(); delete e[1].cache_read_tokens;
  assert.equal(summarizeTranscriptUsage(e, 'c1').cached_tokens, null);
  e[1].input_tokens = -1;
  assert.equal(summarizeTranscriptUsage(e, 'c1').input_tokens, null);
  const f = await fixture(t); await f.manager.tick();
  await fs.appendFile(f.log, JSON.stringify({ type: 'USER_INPUT', step_index: 2, created_at: '2026-11-17T07:10:00Z' }) + '\n');
  await f.manager.tick();
  assert.equal((await f.ledger.loadAll()).observations.length, 0);
  assert.equal(f.manager.getState().metrics.contextCapacity.currentRequest.contextTokens, null);
  await fs.appendFile(f.log, '{broken\n'); await f.manager.tick();
  assert.equal(f.manager.getState().metrics.totalTokens, null);
});
test('history disabled permits live reads without writing a ledger', async t => {
  const f = await fixture(t, false); const state = await f.manager.tick();
  assert.equal(state.metrics.totalTokens, 13528);
  assert.equal((await f.ledger.loadAll()).ledgerEntries.length, 0);
  assert.equal((await f.history.loadAllValidRecords()).records.length, 0);
});
test('missing native cache cannot rebase an already imported native conversation', async t => {
  const f = await fixture(t);
  await f.ledger.syncStatsCache({ sessions: { c1: { ...summarizeTranscriptUsage(events(), 'c1'), input_tokens: 100000 } } });
  await f.manager.tick();
  const entries = (await f.ledger.loadAll()).ledgerEntries;
  assert.equal(entries.length, 1);
  assert.equal(entries[0].inputTokens, 100000);
});
test('starting after a reply archives numeric evidence without inventing a completion transition', async t => {
  const f = await fixture(t);
  f.manager._readRunSummary = () => ({ status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: false, killed: false,
    stepCount: 2, lastModifiedTime: '2026-11-17T07:01:06Z' });
  await f.manager.tick(); await f.manager.tick();
  const records = (await f.history.loadAllValidRecords()).records;
  assert.equal(records.length, 1);
  assert.equal(records[0].totalTokens, 13528);
  assert.equal(records[0].isComplete, false);
  assert.equal(records[0].terminalEvidence, 'step_only');
  assert.equal(f.manager.getState().taskState.phase, 'unknown');
});
