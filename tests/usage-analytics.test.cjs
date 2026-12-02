const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');

const {
  TAIPEI_OFFSET_MS,
  toTaipeiDateKey,
  toTaipeiHour,
  getTaipeiPeriodBounds,
  aggregateUsageDashboard,
  buildUsageHeatmap,
  buildHourlyBucketsFromLedger,
  detectUsageAnomalies,
  AnomalyTracker,
  resolveModelContextLimit,
  computeContextCapacity,
  percentile,
  compareModelPerformance
} = require('../core/usage-analytics.cjs');
const { NotificationPolicy } = require('../core/notification-policy.cjs');
const { NotificationService } = require('../desktop/notification-service.cjs');
const { UsageLedger } = require('../desktop/usage-ledger.cjs');
const { HistoryStorage } = require('../desktop/history-storage.cjs');
const { TelemetryManager } = require('../desktop/telemetry-sources.cjs');
const { StudioService } = require('../desktop/studio-service.cjs');
const { UsageAnalyticsService } = require('../desktop/usage-service.cjs');
const { authorize } = require('../core/ipc-policy.cjs');

test('Asia/Taipei 日/周/月边界与周一起始规则', () => {
  // 2026-11-15T16:30:00Z === 2026-11-16 00:30:00+08:00 (周一)
  const monMorning = Date.parse('2026-11-15T16:30:00.000Z');
  assert.equal(toTaipeiDateKey(monMorning), '2026-11-16');
  assert.equal(toTaipeiHour(monMorning), 0);

  const today = getTaipeiPeriodBounds('today', monMorning);
  assert.equal(today.startDay, '2026-11-16');
  assert.equal(today.endDay, '2026-11-16');
  assert.equal(today.prevStartDay, '2026-11-15');

  const week = getTaipeiPeriodBounds('week', monMorning);
  assert.equal(week.weekStartsOn, 'monday');
  assert.equal(week.startDay, '2026-11-16');
  assert.equal(week.endDay, '2026-11-22');
  assert.equal(week.prevStartDay, '2026-11-09');
  assert.equal(week.prevEndDay, '2026-11-15');

  // 2026-11-22 23:30:00+08:00 (周日深夜) 仍属于同一周
  const sunNight = Date.parse('2026-11-22T15:30:00.000Z');
  const weekSun = getTaipeiPeriodBounds('week', sunNight);
  assert.equal(weekSun.startDay, '2026-11-16');
  assert.equal(weekSun.endDay, '2026-11-22');

  const month = getTaipeiPeriodBounds('month', monMorning);
  assert.equal(month.startDay, '2026-11-01');
  assert.equal(month.endDay, '2026-11-30');
  assert.equal(month.prevStartDay, '2026-10-01');
  assert.equal(month.prevEndDay, '2026-10-31');
});

test('UsageLedger: 重复轮询去重、跨日会话隔离、计数器回退与未开启不写入', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'anti-face-ledger-'));
  try {
    // 1. 默认未开启时严禁写入磁盘
    const disabledLedger = new UsageLedger(dir, { enabled: false });
    await disabledLedger.syncStatsCache({
      sessions: {
        c1: { convo_id: 'c1', model: 'Claude Sonnet 4.6', created_at: '2026-11-16 09:00:00', mtime: Date.parse('2026-11-16T09:10:00+08:00') / 1000, input_tokens: 100, cached_tokens: 50, output_tokens: 40, thinking_tokens: 10, total_tokens: 190 }
      }
    });
    const loadedDisabled = await disabledLedger.loadAll();
    assert.equal(loadedDisabled.ledgerEntries.length, 0);

    // 2. 开启后同步：同日会话、跨日会话、重复轮询、增量更新与回退
    const ledger = new UsageLedger(dir, { enabled: true });
    await ledger.init();

    const mtime1 = Date.parse('2026-11-16T09:10:00+08:00') / 1000;
    const mtimeCross = Date.parse('2026-11-16T10:00:00+08:00') / 1000;
    const stats1 = {
      sessions: {
        sameDay: {
          convo_id: 'sameDay',
          model: 'Claude Sonnet 4.6',
          project: 'hermes',
          created_at: '2026-11-16 09:00:00',
          mtime: mtime1,
          turn_count: 2,
          input_tokens: 1000,
          cached_tokens: 2000,
          output_tokens: 500,
          thinking_tokens: 150,
          total_tokens: 3500
        },
        crossDay: {
          convo_id: 'crossDay',
          model: 'Claude Opus 4.6',
          project: 'hermes',
          created_at: '2026-11-15 23:30:00',
          mtime: mtimeCross,
          turn_count: 4,
          input_tokens: 8000,
          cached_tokens: 12000,
          output_tokens: 2000,
          thinking_tokens: 500,
          total_tokens: 22000
        }
      }
    };

    const firstSync = await ledger.syncStatsCache(stats1);
    assert.equal(firstSync.length, 2);

    // 重复轮询完全相同的快照 -> 不产生任何新条目
    const repeatSync = await ledger.syncStatsCache(stats1);
    assert.equal(repeatSync.length, 0);

    // 跨日会话新增有时间依据的增量 -> 只将增量 600 算入 2026-11-16，不把原本 22000 算入今天
    const mtimeCross2 = Date.parse('2026-11-16T11:20:00+08:00') / 1000;
    const stats2 = {
      sessions: {
        ...stats1.sessions,
        crossDay: {
          ...stats1.sessions.crossDay,
          mtime: mtimeCross2,
          turn_count: 5,
          input_tokens: 8200,
          cached_tokens: 12300,
          output_tokens: 2100,
          thinking_tokens: 550,
          total_tokens: 22600
        }
      }
    };
    const incSync = await ledger.syncStatsCache(stats2);
    assert.equal(incSync.length, 1);
    assert.equal(incSync[0].kind, 'increment');
    assert.equal(incSync[0].totalTokens, 600);
    assert.equal(incSync[0].dayKey, '2026-11-16');
    assert.equal(incSync[0].attribution, 'same_day_multi_hour');
    assert.equal(incSync[0].hour, null);

    // 计数器回退 -> 记录 rebase，不产生负增量或错误放大
    const statsRollback = {
      sessions: {
        sameDay: {
          ...stats1.sessions.sameDay,
          mtime: mtimeCross2,
          input_tokens: 100,
          cached_tokens: 0,
          output_tokens: 50,
          thinking_tokens: 0,
          total_tokens: 150
        }
      }
    };
    const rbSync = await ledger.syncStatsCache(statsRollback);
    assert.equal(rbSync.length, 1);
    assert.equal(rbSync[0].kind, 'rebase');

    // 验证看板聚合口径（推理不重复相加；跨日未拆分部分独立显示；不累加累计快照）
    const { ledgerEntries } = await ledger.loadAll();
    const nowMs = Date.parse('2026-11-16T12:00:00+08:00');
    const dash = aggregateUsageDashboard(ledgerEntries, { rangeType: 'today', nowMs });

    // 今天可归属：sameDay baseline (1000+2000+500=3500) + crossDay increment (200+300+100=600) = 4100
    assert.equal(dash.summary.inputTokens, 1200);
    assert.equal(dash.summary.cachedInputTokens, 2300);
    assert.equal(dash.summary.outputTokens, 600);
    assert.equal(dash.summary.reasoningTokens, 200); // 150 + 50, 不额外加到 outputTokens 上
    assert.equal(dash.summary.totalTokens, 4100);
    assert.equal(dash.summary.reliableSessions, 2);
    assert.equal(dash.summary.reliableRequests, 3); // 2 + 1
    assert.equal(dash.comparison.status, 'insufficient_previous');

    // 跨日基线 22000 必须在 unattributable 中，绝不能算进今天
    assert.equal(dash.unattributable.totalTokens, 22000);
    assert.equal(dash.unattributable.sessions.length, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('损坏账本行隔离而不破坏有效记录', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'anti-face-ledger-corrupt-'));
  try {
    const ledger = new UsageLedger(dir, { enabled: true });
    await ledger.init();
    await fs.writeFile(
      ledger.ledgerFile,
      JSON.stringify({ kind: 'increment', convoId: 'c1', dayKey: '2026-11-16', hour: 10, attribution: 'incremental', inputTokens: 10, cachedInputTokens: 0, outputTokens: 5, provenance: 'real' }) +
      '\n{"broken_json\n',
      'utf8'
    );
    const res = await ledger.loadAll();
    assert.equal(res.ledgerEntries.length, 1);
    assert.equal(res.corruptCount, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('热力图：区分已观测为零与无数据，并保留可追溯明细', () => {
  const nowMs = Date.parse('2026-11-16T15:00:00+08:00');
  const entries = [
    {
      kind: 'increment',
      convoId: 'sess-1',
      model: 'Claude Sonnet 4.6',
      project: 'hermes',
      occurredAt: '2026-11-16T10:15:00+08:00',
      dayKey: '2026-11-16',
      hour: 10,
      attribution: 'incremental',
      inputTokens: 1000,
      cachedInputTokens: 2000,
      outputTokens: 500,
      reasoningTokens: 100,
      turnDelta: 2,
      provenance: 'real',
      dedupeKey: 'e1'
    },
    // 模拟数据绝不混入真实热力图
    {
      kind: 'increment',
      convoId: 'fixture-1',
      model: 'Claude Sonnet 4.6',
      project: 'demo',
      occurredAt: '2026-11-16T11:15:00+08:00',
      dayKey: '2026-11-16',
      hour: 11,
      attribution: 'incremental',
      inputTokens: 99999,
      cachedInputTokens: 0,
      outputTokens: 99999,
      provenance: 'fixture',
      dedupeKey: 'f1'
    }
  ];
  const observations = [
    { kind: 'observation', usageEvidence: 'zero_delta', convoId: 'sess-1', dayKey: '2026-11-16', hour: 9, provenance: 'real' }
  ];

  const hm = buildUsageHeatmap(entries, observations, { rangeType: 'today', nowMs, metric: 'tokens', provenance: 'real' });
  const row = hm.rows[0];
  assert.equal(row.dateKey, '2026-11-16');
  assert.equal(row.cells[8].status, 'no_data');
  assert.equal(row.cells[9].status, 'observed_zero');
  assert.equal(row.cells[10].status, 'has_usage');
  assert.equal(row.cells[10].totalTokens, 3500);
  assert.equal(row.cells[10].breakdown[0].convoId, 'sess-1');
  assert.equal(row.cells[11].status, 'no_data'); // fixture 被完全隔离
});

test('异常消耗检测：最小样本、三类规则、冷却时间、去重与通知策略尊重静音与模拟隔离', () => {
  const baseStart = Date.parse('2026-11-16T01:00:00+08:00');
  const makeBucket = (offsetHours, totalTokens, cachePct = 70) => {
    const ms = baseStart + offsetHours * 3600 * 1000;
    const totalInput = Math.round(totalTokens * 0.8);
    const cached = Math.round(totalInput * (cachePct / 100));
    const input = totalInput - cached;
    const output = totalTokens - totalInput;
    return {
      bucketKey: `${toTaipeiDateKey(ms)} ${String(toTaipeiHour(ms)).padStart(2, '0')}`,
      dayKey: toTaipeiDateKey(ms),
      hour: toTaipeiHour(ms),
      sortMs: ms,
      inputTokens: input,
      cachedInputTokens: cached,
      totalInput,
      outputTokens: output,
      totalTokens,
      cacheRate: cachePct,
      models: ['Claude Sonnet 4.6'],
      projects: ['hermes'],
      convoIds: ['c1']
    };
  };

  // 1. 样本不足时不误报
  const tooFew = [makeBucket(0, 10000), makeBucket(1, 200000)];
  assert.equal(detectUsageAnomalies(tooFew).length, 0);

  // 2. 输入量过小时不误报 cache_drop；输入量充足时同时检出单位时间高消耗突增 + 缓存命中率骤降
  const smallCacheBuckets = [
    makeBucket(0, 10000, 75),
    makeBucket(1, 10000, 75),
    makeBucket(2, 10000, 75),
    makeBucket(3, 10000, 10)
  ];
  assert.equal(detectUsageAnomalies(smallCacheBuckets).some(a => a.ruleType === 'cache_drop'), false);

  const spikeBuckets = [
    makeBucket(0, 30000, 75),
    makeBucket(1, 32000, 72),
    makeBucket(2, 28000, 78),
    makeBucket(3, 33000, 70),
    makeBucket(4, 30000, 74),
    makeBucket(5, 120000, 15) // 基线中位 30k -> 120k >= 3x 且 >= 50k；输入 >= 20k 且缓存 74% -> 15% (下降 > 30pt)
  ];
  const anomalies = detectUsageAnomalies(spikeBuckets);
  assert.ok(anomalies.some(a => a.ruleType === 'spike_rate'));
  assert.ok(anomalies.some(a => a.ruleType === 'cache_drop'));

  // 3. 持续高消耗（连续 3 小时）
  const sustainedBuckets = [
    makeBucket(0, 10000),
    makeBucket(1, 10000),
    makeBucket(2, 10000),
    makeBucket(3, 10000),
    makeBucket(4, 10000),
    makeBucket(5, 35000),
    makeBucket(6, 36000),
    makeBucket(7, 38000)
  ];
  const sustained = detectUsageAnomalies(sustainedBuckets);
  assert.ok(sustained.some(a => a.ruleType === 'sustained_high'));

  // 4. AnomalyTracker 去重与冷却（实时窗口内）
  let wallMs = baseStart + 5 * 3600 * 1000 + 55 * 60 * 1000;
  const tracker = new AnomalyTracker({ cooldownMs: 30 * 60 * 1000, now: () => wallMs });
  const firstEval = tracker.evaluate(spikeBuckets, null, { provenance: 'real' });
  assert.equal(firstEval.length, 2);
  assert.equal(firstEval[0].shouldNotifySystem, true);
  // 同一小时再次轮询 -> 去重
  assert.equal(tracker.evaluate(spikeBuckets, null, { provenance: 'real' }).length, 0);
  // 不同小时但在冷却期内 -> 受冷却保护不重复弹出同类规则
  wallMs += 10 * 60 * 1000;
  const spikeNextHour = [...spikeBuckets.slice(0, -1), makeBucket(5, 30000, 75), makeBucket(6, 130000, 10)];
  assert.equal(tracker.evaluate(spikeNextHour, null, { provenance: 'real' }).length, 0);

  // 5. NotificationPolicy 尊重开关、静音与模拟数据隔离
  const policy = new NotificationPolicy({ now: () => 2000, anomalyCooldownMs: 0 });
  const simDecision = policy.considerAnomaly({ ...firstEval[0], provenance: 'fixture' }, { onUsageAnomaly: true, desktop: true }, { hour: 12, minute: 0 });
  assert.equal(simDecision.reason, 'simulated');
  assert.equal(simDecision.notify, false);

  const quietDecision = policy.considerAnomaly(firstEval[0], { onUsageAnomaly: true, desktop: true, quietEnabled: true, quietStart: '22:00', quietEnd: '08:00' }, { hour: 23, minute: 0 });
  assert.equal(quietDecision.reason, 'quiet');
  assert.equal(quietDecision.notify, false);

  const okDecision = policy.considerAnomaly({ ...firstEval[0], dedupeKey: 'fresh-anom' }, { onUsageAnomaly: true, desktop: true, sound: true }, { hour: 12, minute: 0 });
  assert.equal(okDecision.reason, 'accepted');
  assert.equal(okDecision.notify, true);
  assert.equal(okDecision.play, true);
});

test('上下文容量监控：宿主元数据优先、官方核对、未知模型不猜测、不可用降级与禁止累计值充当上下文', async () => {
  // 1. 宿主元数据优先
  const hostMeta = resolveModelContextLimit('Claude Sonnet 4.6', 500000);
  assert.equal(hostMeta.source, 'host_metadata');
  assert.equal(hostMeta.limit, 500000);

  // 2. 官方参考匹配
  const ref = resolveModelContextLimit('Gemini 4 Argon');
  assert.equal(ref.source, 'official_reference');
  assert.equal(ref.limit, 1048576);
  assert.equal(ref.checkedAt, '2026-11-16');

  // 3. 未知模型绝不猜测
  const unk = resolveModelContextLimit('Some Unknown Model X');
  assert.equal(unk.source, 'unknown');
  assert.equal(unk.limit, null);

  // 4. 禁止用 sessionTotalTokens 替代 currentRequest.contextTokens
  const unavail = computeContextCapacity({
    model: 'Claude Sonnet 4.6',
    requestInputTokens: null,
    sessionTotalTokens: 900000,
    measurementKind: 'unavailable'
  });
  assert.equal(unavail.currentRequest.contextTokens, null);
  assert.equal(unavail.usedPercent, null);
  assert.equal(unavail.sessionTotals.totalTokens, 900000);

  // 5. 接近上限分级提醒
  const warn = computeContextCapacity({
    model: 'Claude Sonnet 4.6',
    requestInputTokens: 700000,
    requestCachedTokens: 210000,
    requestOutputTokens: 1200,
    sessionTotalTokens: 4500000
  });
  assert.equal(warn.currentRequest.contextTokens, 910000);
  assert.equal(warn.usedPercent, 91);
  assert.equal(warn.remainingTokens, 90000);
  assert.equal(warn.warningLevel, 'critical');

  // 6. TelemetryManager 从 transcript.jsonl 读取单步实测上下文
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'anti-face-ctx-'));
  try {
    const logDir = path.join(dir, 'brain', 'convo-ctx', '.system_generated', 'logs');
    await fs.mkdir(logDir, { recursive: true });
    await fs.writeFile(
      path.join(logDir, 'transcript.jsonl'),
      JSON.stringify({ type: 'USER_INPUT', step_index: 0, created_at: '2026-11-16T10:00:00Z' }) + '\n' +
      JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 1, status: 'DONE', created_at: '2026-11-16T10:00:02Z', input_tokens: 12000, cache_read_tokens: 8000, output_tokens: 300 }) + '\n',
      'utf8'
    );
    await fs.writeFile(
      path.join(dir, 'antigravity_stats_cache.json'),
      JSON.stringify({ sessions: { 'convo-ctx': { model: 'Claude Sonnet 4.6', input_tokens: 50000, cached_tokens: 40000, output_tokens: 3000, total_tokens: 93000 } } }),
      'utf8'
    );
    const manager = new TelemetryManager({
      appDataDir: dir,
      themeService: { status: { state: 'ready' }, listTargets: async () => [{ id: 'w1', url: 'https://127.0.0.1/c/convo-ctx', isCurrent: true }] }
    });
    const state = await manager.tick();
    assert.equal(state.metrics.contextCapacity.measurementKind, 'measured');
    assert.equal(state.metrics.contextCapacity.currentRequest.contextTokens, 20000); // 12000 + 8000，绝非 93000!
    assert.equal(state.metrics.contextCapacity.sessionTotals.totalTokens, 93000);
    assert.equal(state.metrics.contextCapacity.limitInfo.limit, 1000000);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('模型实际表现对比：真实/模拟隔离、缺失不补零、百分位数、单步不计作完成', () => {
  assert.equal(percentile([10, 20, 30, 40], 0.5), 25);
  assert.equal(percentile([10, 20, 30, 40], 0.95), 38.5);

  const records = [
    // 模拟数据必须被剔除
    { model: 'Claude Sonnet 4.6', provenance: 'fixture', durationSeconds: 1, outputTokens: 999999, status: 'completed', isComplete: true },
    // 单步 DONE：不能计作成功！
    { model: 'Claude Sonnet 4.6', provenance: 'real', project: 'hermes', taskCategory: '代码', occurredAt: '2026-11-16T10:00:00+08:00', durationSeconds: 10, latencyMs: 500, averageSpeedToks: 20, inputTokens: 1000, cachedInputTokens: 1000, outputTokens: 200, status: 'unknown', terminalEvidence: 'step_only', isComplete: false, attempts: null },
    // 缺失 durationSeconds / outputTokens 的记录：不能补 0！
    { model: 'Claude Sonnet 4.6', provenance: 'real', project: 'hermes', taskCategory: '代码', occurredAt: '2026-11-16T11:00:00+08:00', durationSeconds: null, latencyMs: 700, averageSpeedToks: null, inputTokens: null, cachedInputTokens: null, outputTokens: null, status: 'completed', isComplete: true, attempts: 2 },
    // 可靠终态失败
    { model: 'Claude Sonnet 4.6', provenance: 'real', project: 'hermes', taskCategory: '代码', occurredAt: '2026-11-16T12:00:00+08:00', durationSeconds: 30, latencyMs: 900, averageSpeedToks: 15, inputTokens: 2000, cachedInputTokens: 0, outputTokens: 400, status: 'failed', isComplete: false, attempts: 1 }
  ];

  const comp = compareModelPerformance(records, { rangeType: 'all' });
  assert.equal(comp.excludedFixtureCount, 1);
  assert.equal(comp.totalRealRecords, 3);
  assert.equal(comp.models.length, 1);

  const row = comp.models[0];
  assert.equal(row.sampleCount, 3);
  // duration 有效只有 2 条 (10, 30) -> mean = 20，未把 null 补成 0！
  assert.equal(row.duration.validCount, 2);
  assert.equal(row.duration.mean, 20);
  // 可靠终态只有 2 条（1 成功 + 1 失败），step_only 被排除！
  assert.equal(row.outcomes.reliableTerminalCount, 2);
  assert.equal(row.outcomes.successRate, 50);
  assert.equal(row.outcomes.failureRate, 50);
  assert.equal(row.outcomes.retryValidCount, 2);
  assert.equal(row.outcomes.retryRate, 50);
  assert.ok(row.warnings.some(w => w.includes('缺失 Token')));
});

test('任务完成 / 任务中断 / 需要用户操作 提醒全链路：单步 DONE 不误报，运行态归位/中断/等待准确触发', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'anti-face-task-notify-'));
  try {
    const logDir = path.join(dir, 'brain', 'convo-notify', '.system_generated', 'logs');
    await fs.mkdir(logDir, { recursive: true });
    await fs.writeFile(
      path.join(logDir, 'transcript.jsonl'),
      JSON.stringify({ type: 'USER_INPUT', step_index: 0, created_at: '2026-11-16T10:00:00Z' }) + '\n' +
      JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 1, status: 'DONE', created_at: '2026-11-16T10:00:02Z' }) + '\n',
      'utf8'
    );

    let mockSummary = { status: 'CASCADE_RUN_STATUS_IDLE', not_fully_idle: false, killed: false, step_count: 2, last_modified_time: 't1' };
    let mockUi = { needsUserAction: false };
    let isConnected = true;

    const manager = new TelemetryManager({
      appDataDir: dir,
      themeService: {
        get status() { return { state: isConnected ? 'ready' : 'detached' }; },
        listTargets: async () => isConnected ? [{ id: 't1', url: 'https://127.0.0.1/c/convo-notify', isCurrent: true }] : []
      },
      readRunSummary: () => mockSummary,
      readCdpUiState: () => mockUi
    });

    const delivered = [];
    const notifications = new NotificationService({
      player: { play: async (name) => { delivered.push({ kind: 'sound', name }); return { ok: true }; } },
      notifier: { show: (title, body) => { delivered.push({ kind: 'desktop', title, body }); return { supported: true, requested: true }; } },
      policy: new NotificationPolicy({ cooldownMs: 0, now: () => Date.now() }),
      local: () => ({ hour: 14, minute: 0 })
    });

    const studio = Object.create(StudioService.prototype);
    Object.assign(studio, {
      selectedTargetId: 't1',
      lastPhase: null,
      lastTask: null,
      lastTransition: null,
      notifications,
      round5: { getTargetState: () => ({ isForeground: false }) },
      preferences: {
        notifications: {
          onComplete: true,
          onInterrupted: true,
          onFailed: true,
          onWaitingUser: true,
          desktop: true,
          sound: true,
          quietEnabled: false
        }
      }
    });

    // 1. 中途接入已 IDLE 的会话：不误报完成
    let state = await manager.tick();
    assert.equal(state.taskState.phase, 'unknown');
    studio.observeTelemetry(state);
    assert.equal(delivered.length, 0);

    // 2. 会话进入 RUNNING -> 然后检测到需要用户操作按钮 -> 触发 waiting_user
    mockSummary = { status: 'CASCADE_RUN_STATUS_RUNNING', not_fully_idle: true, killed: false, step_count: 3, last_modified_time: 't2' };
    state = await manager.tick();
    assert.equal(state.taskState.phase, 'running');
    studio.observeTelemetry(state);

    mockUi = { needsUserAction: true };
    state = await manager.tick();
    assert.equal(state.taskState.phase, 'waiting_user');
    studio.observeTelemetry(state);
    assert.ok(delivered.some(d => d.kind === 'desktop' && d.title === '需要你操作'));

    // 3. 用户批准继续后运行结束归位 IDLE -> 触发任务完成提醒
    mockUi = { needsUserAction: false };
    mockSummary = { status: 'CASCADE_RUN_STATUS_IDLE', not_fully_idle: false, killed: false, step_count: 4, last_modified_time: 't3' };
    state = await manager.tick();
    assert.equal(state.taskState.phase, 'completed');
    studio.observeTelemetry(state);
    assert.ok(delivered.some(d => d.kind === 'desktop' && d.title === '任务已完成'));

    // 4. 再次运行后被 killed -> 触发任务中断提醒
    await fs.appendFile(
      path.join(logDir, 'transcript.jsonl'),
      JSON.stringify({ type: 'USER_INPUT', step_index: 5, created_at: '2026-11-16T10:05:00Z' }) + '\n',
      'utf8'
    );
    mockSummary = { status: 'CASCADE_RUN_STATUS_RUNNING', not_fully_idle: true, killed: false, step_count: 5, last_modified_time: 't4' };
    state = await manager.tick();
    studio.observeTelemetry(state);

    mockSummary = { status: 'CASCADE_RUN_STATUS_IDLE', not_fully_idle: false, killed: true, step_count: 6, last_modified_time: 't5' };
    state = await manager.tick();
    assert.equal(state.taskState.phase, 'cancelled');
    studio.observeTelemetry(state);
    assert.ok(delivered.some(d => d.kind === 'desktop' && d.title === '任务已中断'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('UsageAnalyticsService: 端到端串联看板、热力图、异常提醒与模型对比（含会话聚合不重复累加）', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'anti-face-usage-svc-'));
  try {
    const historyStorage = new HistoryStorage(dir, { enabled: true });
    const usageLedger = new UsageLedger(dir, { enabled: true });
    await historyStorage.init();
    await usageLedger.init();

    const nowMs = Date.parse('2026-11-16T14:00:00+08:00');
    const appDataDir = path.join(dir, 'appData');
    await fs.mkdir(appDataDir, { recursive: true });
    await fs.writeFile(
      path.join(appDataDir, 'antigravity_stats_cache.json'),
      JSON.stringify({
        sessions: {
          s1: {
            convo_id: 's1',
            model: 'Claude Sonnet 4.6',
            project: 'hermes',
            created_at: '2026-11-16 10:00:00',
            mtime: Date.parse('2026-11-16T10:20:00+08:00') / 1000,
            duration_sec: 120,
            turn_count: 3,
            input_tokens: 10000,
            cached_tokens: 20000,
            output_tokens: 5000,
            thinking_tokens: 1000,
            total_tokens: 35000,
            tool_counts: { run_command: 2 }
          },
          s2: {
            convo_id: 's2',
            model: 'Gemini 3.8 Flash',
            project: 'alpha',
            created_at: '2026-11-15 23:45:00',
            mtime: Date.parse('2026-11-16T00:15:00+08:00') / 1000,
            duration_sec: 300,
            turn_count: 5,
            input_tokens: 8000,
            cached_tokens: 2000,
            output_tokens: 2000,
            thinking_tokens: 0,
            total_tokens: 12000
          }
        }
      }),
      'utf8'
    );

    const svc = new UsageAnalyticsService({
      historyStorage,
      usageLedger,
      telemetryManager: { appDataDir, mode: 'host' },
      getNotificationContext: () => ({ safeMode: false, prefs: { onUsageAnomaly: false } })
    });

    const dash = await svc.getDashboard({ rangeType: 'today', nowMs });
    assert.equal(dash.historyEnabled, true);
    assert.equal(dash.summary.totalTokens, 35000);
    assert.equal(dash.unattributable.totalTokens, 12000); // 跨日会话未算进今天

    const hm = await svc.getHeatmap({ rangeType: 'today', nowMs });
    assert.equal(hm.rows[0].cells[10].status, 'has_usage');
    assert.equal(hm.rows[0].cells[10].totalTokens, 35000);

    const compSessions = await svc.getModelComparison({ sampleSource: 'sessions', nowMs });
    assert.equal(compSessions.models.length, 2);
    const sonnet = compSessions.models.find(m => m.model === 'Claude Sonnet 4.6');
    assert.equal(sonnet.sampleCount, 1);
    assert.equal(sonnet.outcomes.reliableTerminalCount, 0);
    assert.equal(sonnet.outcomes.successRate, null);

    // IPC 权限边界：只有 main 窗口允许调用统计分析通道
    for (const ch of ['usage:dashboard', 'usage:heatmap', 'usage:anomalies', 'usage:modelComparison']) {
      assert.equal(authorize('main', ch), true);
      assert.equal(authorize('mini', ch), false);
      assert.equal(authorize('switcher', ch), false);
      assert.equal(authorize(null, ch), false);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('R1-R6 专项回归：并发/乱序/失败回滚/重启水位/跨午夜跨小时/缺失保留/轮次上下文隔离/模型切换/历史尖峰不弹窗', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'anti-face-r1-r6-'));
  const ms = s => Date.parse(s + '+08:00');
  try {
    // R5 扩展：同值并发、不同值并发、乱序旧快照、落盘失败不提交水位、重启恢复
    const l5Dir = path.join(dir, 'r5');
    const l5 = new UsageLedger(l5Dir, { enabled: true });
    await l5.init();
    const snap = (inp, t) => ({
      sessions: {
        c1: {
          convo_id: 'c1', model: 'Claude Sonnet 4.6', project: 'p',
          created_at: '2026-11-16 09:00:00', mtime: ms(t) / 1000,
          input_tokens: inp, cached_tokens: 0, output_tokens: 0, thinking_tokens: 0
        }
      }
    });
    await l5.syncStatsCache(snap(100, '2026-11-16T09:00:00'));
    await Promise.all([
      l5.syncStatsCache(snap(200, '2026-11-16T09:05:00')),
      l5.syncStatsCache(snap(200, '2026-11-16T09:05:00')),
      l5.syncStatsCache(snap(300, '2026-11-16T09:10:00'))
    ]);
    // 乱序更早快照必须被忽略，不能回退或重复计费
    await l5.syncStatsCache(snap(150, '2026-11-16T09:02:00'));

    // 模拟一次落盘失败：内存水位不能提前更新
    const origAppend = fs.appendFile;
    let failOnce = true;
    fs.appendFile = async (p, ...rest) => {
      if (failOnce && p === l5.ledgerFile) {
        failOnce = false;
        throw new Error('ENOSPC');
      }
      return origAppend.call(fs, p, ...rest);
    };
    await assert.rejects(() => l5.syncStatsCache(snap(450, '2026-11-16T09:15:00')), /ENOSPC/);
    fs.appendFile = origAppend;
    // 失败后重试必须完整写入 300->450 的 150 增量
    await l5.syncStatsCache(snap(450, '2026-11-16T09:15:00'));

    // 重启新实例从磁盘恢复水位后，再同步相同快照及增量
    const l5Restart = new UsageLedger(l5Dir, { enabled: true });
    await l5Restart.syncStatsCache(snap(450, '2026-11-16T09:15:00'));
    await l5Restart.syncStatsCache(snap(500, '2026-11-16T09:20:00'));
    const all5 = (await l5Restart.loadAll()).ledgerEntries;
    const sum5 = all5.filter(e => e.kind === 'baseline' || e.kind === 'increment').reduce((s, e) => s + e.totalTokens, 0);
    assert.equal(sum5, 500);

    // R1 扩展：同小时 -> 小时格；同日跨小时 -> 日看板计入但热力图进 unplaced；跨午夜 -> 日/时均进无法归属
    const l1 = new UsageLedger(path.join(dir, 'r1'), { enabled: true });
    await l1.init();
    const snap1 = (inp, t) => ({
      sessions: {
        c1: {
          convo_id: 'c1', model: 'Claude Sonnet 4.6', project: 'p',
          created_at: '2026-11-15 23:10:00', mtime: ms(t) / 1000,
          input_tokens: inp, cached_tokens: 0, output_tokens: 0, thinking_tokens: 0
        }
      }
    });
    await l1.syncStatsCache(snap1(1000, '2026-11-15T23:30:00')); // baseline 属于昨日 23 时
    await l1.syncStatsCache(snap1(2000, '2026-11-16T00:30:00')); // 跨午夜 +1000 -> cross_day_unsplit
    await l1.syncStatsCache(snap1(2400, '2026-11-16T00:50:00')); // 同小时 00:30->00:50 +400 -> exact_hour 0
    await l1.syncStatsCache(snap1(2700, '2026-11-16T01:20:00')); // 同日跨小时 00:50->01:20 +300 -> same_day_multi_hour
    const e1 = (await l1.loadAll()).ledgerEntries;
    const d1 = aggregateUsageDashboard(e1, { rangeType: 'today', nowMs: ms('2026-11-16T12:00:00') });
    assert.equal(d1.summary.totalTokens, 700); // 400 + 300
    assert.equal(d1.prevSummary.totalTokens, 1000); // 昨日 baseline
    assert.equal(d1.unattributable.totalTokens, 1000); // 仅跨午夜增量
    const h1 = buildUsageHeatmap(e1, [], { rangeType: 'today', nowMs: ms('2026-11-16T12:00:00') });
    assert.equal(h1.rows[0].cells[0].totalTokens, 400);
    assert.equal(h1.rows[0].cells[1].status, 'no_data'); // 300 跨小时未强行算到 01 时
    assert.equal(h1.unplaced.totalTokens, 1300); // 1000 跨午夜 + 300 同日跨小时

    // R2 扩展：缺失缓存字段不补零，保留已知部分小计但不冒充完整费用，且不误报 cache_drop
    const l2 = new UsageLedger(path.join(dir, 'r2'), { enabled: true });
    await l2.init();
    await l2.syncStatsCache({
      sessions: {
        c2: {
          convo_id: 'c2', model: 'Claude Sonnet 4.6', project: 'p',
          created_at: '2026-11-16 10:00:00', mtime: ms('2026-11-16T10:15:00') / 1000,
          input_tokens: 1000, cached_tokens: null, output_tokens: 100, thinking_tokens: null
        }
      }
    });
    const e2 = (await l2.loadAll()).ledgerEntries;
    const h2 = buildUsageHeatmap(e2, [], { rangeType: 'today', metric: 'cost', nowMs: ms('2026-11-16T12:00:00') });
    const c2Cell = h2.rows[0].cells[10];
    assert.equal(c2Cell.cachedInputTokens, null);
    assert.equal(c2Cell.costUsd, null);
    assert.equal(c2Cell.costSubtotalUsd, 0.0045); // 1000*3/1e6 + 100*15/1e6 = 0.003 + 0.0015 = 0.0045
    assert.equal(c2Cell.hasUnpricedTokens, true);
    const buckets2 = buildHourlyBucketsFromLedger(e2, 'real');
    assert.equal(buckets2[0].cacheRate, null);

    // R3 扩展：同轮多步更新可更新实测值；新轮 USER_INPUT 后立即可变不可用；切换模式清空上下文
    const appDir3 = path.join(dir, 'r3');
    const logDir3 = path.join(appDir3, 'brain', 'c3', '.system_generated', 'logs');
    await fs.mkdir(logDir3, { recursive: true });
    const tFile3 = path.join(logDir3, 'transcript.jsonl');
    await fs.writeFile(tFile3, [
      JSON.stringify({ type: 'USER_INPUT', step_index: 0, created_at: '2026-11-16T01:00:00Z' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 1, status: 'DONE', created_at: '2026-11-16T01:00:02Z', input_tokens: 1000, cache_read_tokens: 500, output_tokens: 50 }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 2, status: 'DONE', created_at: '2026-11-16T01:00:04Z', input_tokens: 2000, cache_read_tokens: 1000, output_tokens: 80 })
    ].join('\n') + '\n');
    await fs.writeFile(path.join(appDir3, 'antigravity_stats_cache.json'), JSON.stringify({
      sessions: { c3: { convo_id: 'c3', model: 'Claude Sonnet 4.6', input_tokens: 3000, cached_tokens: 1500, output_tokens: 130, total_tokens: 4630 } }
    }));
    const tm3 = new TelemetryManager({
      appDataDir: appDir3,
      themeService: { status: { state: 'ready' }, listTargets: async () => [{ id: 'w1', url: 'https://127.0.0.1/c/c3', isCurrent: true }] }
    });
    let st3 = await tm3.tick();
    assert.equal(st3.metrics.contextCapacity.currentRequest.contextTokens, 3000); // 2000 + 1000
    assert.equal(st3.metrics.contextCapacity.measurementKind, 'measured');

    await fs.appendFile(tFile3, JSON.stringify({ type: 'USER_INPUT', step_index: 3, created_at: '2026-11-16T01:01:00Z' }) + '\n');
    st3 = await tm3.tick();
    assert.equal(st3.metrics.contextCapacity.currentRequest.contextTokens, null);
    assert.equal(st3.metrics.contextCapacity.measurementKind, 'unavailable');
    tm3.setMode('fixture');
    assert.equal(tm3.getState().metrics.contextCapacity.measurementKind, 'fixture');
    tm3.setMode('host');
    assert.equal(tm3.getState().metrics.contextCapacity.currentRequest.contextTokens, null);
    tm3.stop();

    // R4 扩展：会话内切换模型 + 时间范围过滤
    const l4 = new UsageLedger(path.join(dir, 'r4'), { enabled: true });
    await l4.init();
    await l4.syncStatsCache({
      sessions: {
        c4: {
          convo_id: 'c4', model: 'Claude Sonnet 4.6', project: 'p',
          created_at: '2026-11-15 10:00:00', mtime: ms('2026-11-15T10:20:00') / 1000,
          duration_sec: 120, input_tokens: 1000, cached_tokens: 0, output_tokens: 100, thinking_tokens: 0
        }
      }
    });
    // 次日在 11-16 切换模型（需先有 11-16 同日基线或同日切模型；此处同日切换与跨日各自隔离）
    await l4.syncStatsCache({
      sessions: {
        c4: {
          convo_id: 'c4', model: 'Claude Opus 4.6', project: 'p',
          created_at: '2026-11-15 10:00:00', mtime: ms('2026-11-15T10:40:00') / 1000,
          duration_sec: 200, input_tokens: 1500, cached_tokens: 0, output_tokens: 200, thinking_tokens: 0
        }
      }
    });
    const svc4 = new UsageAnalyticsService({ usageLedger: l4, historyStorage: { enabled: true } });
    const compAll4 = await svc4.getModelComparison({ sampleSource: 'sessions', rangeType: 'all', nowMs: ms('2026-11-16T12:00:00') });
    const sonnet4 = compAll4.models.find(m => m.model === 'Claude Sonnet 4.6');
    const opus4 = compAll4.models.find(m => m.model === 'Claude Opus 4.6');
    assert.equal(sonnet4.tokens.totalInput, 1000);
    assert.equal(opus4.tokens.totalInput, 500);
    assert.equal(sonnet4.duration.validCount, 0); // 混合模型耗时不可拆算
    assert.equal(opus4.duration.validCount, 0);
    // 选今天 (11-16) 不应把 11-15 的整段用量纳入
    const compToday4 = await svc4.getModelComparison({ sampleSource: 'sessions', rangeType: 'today', nowMs: ms('2026-11-16T12:00:00') });
    assert.equal(compToday4.totalRealRecords, 0);

    // R6 扩展：首次导入旧尖峰记录入列表但不弹窗；重启后去重不再重复写入或报警
    const appDir6 = path.join(dir, 'r6');
    const l6Dir = path.join(dir, 'r6-ledger');
    await fs.mkdir(appDir6, { recursive: true });
    const l6 = new UsageLedger(l6Dir, { enabled: true });
    await l6.init();
    const oldSessions = {};
    for (let i = 0; i < 7; i++) {
      const hr = String(i).padStart(2, '0');
      oldSessions['h' + i] = {
        convo_id: 'h' + i, model: 'Claude Sonnet 4.6', project: 'p',
        created_at: `2026-10-01 ${hr}:00:00`, mtime: ms(`2026-10-01T${hr}:10:00`) / 1000,
        input_tokens: i === 6 ? 1000000 : 1000, cached_tokens: 0, output_tokens: 0, thinking_tokens: 0
      };
    }
    await fs.writeFile(path.join(appDir6, 'antigravity_stats_cache.json'), JSON.stringify({ sessions: oldSessions }));
    const notified6 = [];
    const tm6 = new TelemetryManager({
      appDataDir: appDir6,
      historyStorage: { enabled: true },
      usageLedger: l6,
      anomalyTracker: new AnomalyTracker({ now: () => ms('2026-11-16T12:00:00') }),
      onAnomalyDetected: a => notified6.push(a),
      themeService: { status: { state: 'ready' }, listTargets: async () => [{ id: 'w', url: 'https://127.0.0.1/c/h6', isCurrent: true }] }
    });
    await tm6.tick();
    assert.equal(notified6.length, 0);
    const savedAnom6 = await l6.loadAnomalies();
    assert.equal(savedAnom6.length, 1); // 历史异常仍保留在列表中供回溯查看
    assert.equal(savedAnom6[0].shouldNotifySystem, false);
    assert.equal(savedAnom6[0].isHistorical, true);
    tm6.stop();

    // 模拟重启后再次读取同批账本：hydrateSeen 防跨重启重复记录/报警
    const l6Restart = new UsageLedger(l6Dir, { enabled: true });
    const tm6Restart = new TelemetryManager({
      appDataDir: appDir6,
      historyStorage: { enabled: true },
      usageLedger: l6Restart,
      anomalyTracker: new AnomalyTracker({ now: () => ms('2026-11-16T12:05:00') }),
      onAnomalyDetected: a => notified6.push(a),
      themeService: { status: { state: 'ready' }, listTargets: async () => [{ id: 'w', url: 'https://127.0.0.1/c/h6', isCurrent: true }] }
    });
    await tm6Restart.tick();
    assert.equal(notified6.length, 0);
    assert.equal((await l6Restart.loadAnomalies()).length, 1);
    tm6Restart.stop();
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
