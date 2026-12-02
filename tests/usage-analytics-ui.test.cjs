const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const { chromium } = require('playwright');
const {
  aggregateUsageDashboard,
  buildUsageHeatmap,
  compareModelPerformance,
  computeContextCapacity
} = require('../core/usage-analytics.cjs');

test('analytics UI: context monitor, dashboard, heatmap, anomalies, model comparison, notification toggles & narrow layout', { timeout: 60000 }, async () => {
  const root = path.resolve(__dirname, '../dist');
  const server = http.createServer(async (req, res) => {
    try {
      const route = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
      const file = path.resolve(root, '.' + (route === '/' ? '/index.html' : route));
      if (!file.startsWith(root + path.sep)) { res.writeHead(403).end(); return; }
      const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };
      res.setHeader('Content-Type', mime[path.extname(file)] || 'application/octet-stream');
      res.end(await fs.readFile(file));
    } catch { res.writeHead(404).end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

  const nowMs = Date.parse('2026-11-16T15:30:00+08:00');
  const ledgerEntries = [
    {
      kind: 'increment', convoId: 'sess-alpha-001', model: 'Claude Sonnet 4.6', project: 'hermes',
      occurredAt: '2026-11-16T10:15:00+08:00', dayKey: '2026-11-16', hour: 10, attribution: 'incremental',
      inputTokens: 18000, cachedInputTokens: 64000, outputTokens: 5200, reasoningTokens: 1200, turnDelta: 4, provenance: 'real', dedupeKey: 'k1'
    },
    {
      kind: 'increment', convoId: 'sess-alpha-001', model: 'Claude Sonnet 4.6', project: 'hermes',
      occurredAt: '2026-11-16T14:20:00+08:00', dayKey: '2026-11-16', hour: 14, attribution: 'incremental',
      inputTokens: 90000, cachedInputTokens: 20000, outputTokens: 12000, reasoningTokens: 3000, turnDelta: 6, provenance: 'real', dedupeKey: 'k2'
    },
    {
      kind: 'increment', convoId: 'sess-beta-002', model: 'Claude Opus 4.6', project: 'anti_face',
      occurredAt: '2026-11-15T20:10:00+08:00', dayKey: '2026-11-15', hour: 20, attribution: 'incremental',
      inputTokens: 12000, cachedInputTokens: 38000, outputTokens: 3600, reasoningTokens: 800, turnDelta: 2, provenance: 'real', dedupeKey: 'k3'
    },
    {
      kind: 'baseline', convoId: 'sess-cross-003', model: 'Gemini 3.8 Flash', project: 'hermes',
      occurredAt: '2026-11-16T01:00:00+08:00', dayKey: null, hour: null, spanStartDay: '2026-11-15', spanEndDay: '2026-11-16', attribution: 'cross_day_unsplit',
      inputTokens: 15000, cachedInputTokens: 25000, outputTokens: 4000, reasoningTokens: 500, turnCount: 5, provenance: 'real', dedupeKey: 'k4'
    }
  ];
  const observations = [
    { kind: 'observation', usageEvidence: 'zero_delta', convoId: 'sess-alpha-001', dayKey: '2026-11-16', hour: 9, provenance: 'real' },
    { kind: 'observation', usageEvidence: 'zero_delta', convoId: 'sess-alpha-001', dayKey: '2026-11-16', hour: 11, provenance: 'real' }
  ];
  const historyRecords = [
    { id: 'r1', model: 'Claude Sonnet 4.6', project: 'hermes', taskCategory: '代码与命令执行', occurredAt: '2026-11-16T10:15:00+08:00', durationSeconds: 18, latencyMs: 650, averageSpeedToks: 28.4, inputTokens: 18000, cachedInputTokens: 64000, outputTokens: 5200, status: 'completed', isComplete: true, attempts: 1, provenance: 'real' },
    { id: 'r2', model: 'Claude Sonnet 4.6', project: 'hermes', taskCategory: '代码与命令执行', occurredAt: '2026-11-16T14:20:00+08:00', durationSeconds: 42, latencyMs: 920, averageSpeedToks: 24.1, inputTokens: 90000, cachedInputTokens: 20000, outputTokens: 12000, status: 'failed', isComplete: false, attempts: 2, provenance: 'real' },
    { id: 'r3', model: 'Claude Opus 4.6', project: 'anti_face', taskCategory: '检索与阅读', occurredAt: '2026-11-15T20:10:00+08:00', durationSeconds: 26, latencyMs: 1100, averageSpeedToks: 19.5, inputTokens: 12000, cachedInputTokens: 38000, outputTokens: 3600, status: 'unknown', terminalEvidence: 'step_only', isComplete: false, attempts: null, provenance: 'real' },
    { id: 'r4', model: 'Claude Sonnet 4.6', project: 'demo', occurredAt: '2026-11-16T15:00:00+08:00', durationSeconds: 1, outputTokens: 999999, status: 'completed', isComplete: true, provenance: 'fixture' }
  ];

  const payload = {
    telemetry: {
      taskState: { phase: 'generating', taskId: 'convo-live:turn:4', conversationId: 'convo-live', activeToolsCount: 1, isStale: false, observedSeconds: 14, durationKind: 'observed', unavailableReason: null, lastUpdateIso: '2026-11-16T07:30:00.000Z' },
      metrics: {
        usageScope: 'conversation', latencyMs: 650, rollingSpeed: null, rollingSpeedStatus: 'unavailable', averageSpeedToks: 26.8,
        inputTokens: 108000, cachedInputTokens: 84000, totalInput: 192000, cacheRate: 43.8, outputTokens: 17200, reasoningTokens: 4200,
        totalOutput: 17200, visibleOutput: 13000, totalTokens: 209200, model: 'Claude Sonnet 4.6', project: 'hermes',
        targetId: 't1', targetTitle: 'Antigravity - hermes', connectionStatus: 'ready', provenance: 'real', isStale: false,
        lastUpdated: '2026-11-16T07:30:00.000Z', unavailableReason: null,
        contextCapacity: computeContextCapacity({
          model: 'Claude Sonnet 4.6', requestInputTokens: 280000, requestCachedTokens: 545000, requestOutputTokens: 1400,
          sessionTotalTokens: 2092000, sessionOutputTokens: 172000, sessionCachedTokens: 840000,
          measurementKind: 'measured', source: 'transcript.jsonl (step #12)', updatedAt: '2026-11-16T07:30:00.000Z'
        })
      },
      capabilities: { streamingSpeed: false, streamingExplanation: '宿主未暴露逐 Token 流式时间。', finalTokens: true, cacheRate: true, provenance: 'real', unavailableReason: null }
    },
    dashboardWeek: { ...aggregateUsageDashboard(ledgerEntries, { rangeType: 'week', nowMs, groupBy: 'model' }), historyEnabled: true, telemetryMode: 'host' },
    dashboardToday: { ...aggregateUsageDashboard(ledgerEntries, { rangeType: 'today', nowMs, groupBy: 'project' }), historyEnabled: true, telemetryMode: 'host' },
    heatmapTokens: { ...buildUsageHeatmap(ledgerEntries, observations, { rangeType: '7d', nowMs, metric: 'tokens' }), historyEnabled: true, telemetryMode: 'host' },
    heatmapCost: { ...buildUsageHeatmap(ledgerEntries, observations, { rangeType: '7d', nowMs, metric: 'cost' }), historyEnabled: true, telemetryMode: 'host' },
    anomalies: {
      anomalies: [
        {
          id: 'a1', ruleType: 'spike_rate', severity: 'critical', occurredAt: '2026-11-16T06:20:00.000Z',
          taipeiTime: '2026-11-16 14:00 (Asia/Taipei)', bucketKey: '2026-11-16 14',
          observedValue: 122000, observedLabel: '122,000 Token/小时', baselineValue: 26000, thresholdValue: 78000,
          baselineLabel: '近期小时中位基线 26,000 Token（阈值 78,000）',
          reason: '单小时消耗达到近期中位基线的 4.7 倍（样本 6 个活跃小时）',
          scope: { convoId: 'sess-alpha-001', model: 'Claude Sonnet 4.6', project: 'hermes' }, provenance: 'real', dedupeKey: 'spike_rate|2026-11-16 14'
        }
      ],
      historyEnabled: true, telemetryMode: 'host',
      notificationStatus: { safeMode: false, prefs: { onUsageAnomaly: true, quietEnabled: false } }
    },
    compTasks: { ...compareModelPerformance(historyRecords, { rangeType: 'all', nowMs }), sampleSource: 'tasks', historyEnabled: true, telemetryMode: 'host' },
    compSessions: { ...compareModelPerformance(historyRecords.map(r => ({ ...r, status: 'unknown', isComplete: false, terminalEvidence: 'unverified' })), { rangeType: 'all', nowMs }), sampleSource: 'sessions', historyEnabled: true, telemetryMode: 'host' }
  };

  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));

    await page.addInitScript((mock) => {
      let prefs = { notifications: { onComplete: false, onFailed: true, onInterrupted: true, onWaitingUser: true, onUsageAnomaly: true, desktop: true, sound: true, volume: 0.4, quietEnabled: false, quietStart: '22:00', quietEnd: '08:00' }, tray: { closeToTray: false }, shortcuts: { enabled: false, bindings: {} } };
      window.antiFace = {
        loadSettings: async () => ({ settings: { schemaVersion: 1, themeId: 'graphite', appearance: { blur: 10, opacity: 80, radius: 10, wallpaper: null }, history: { enabled: true, retentionDays: 30 } }, warning: null }),
        saveSettings: async s => s,
        listTargets: async () => [{ id: 't1', title: 'Antigravity - hermes', url: 'https://127.0.0.1/c/convo-live', state: 'ready', isCurrent: true }],
        inspect: async () => ({ state: 'ready', message: '已连接', host: { installed: true, version: '2.19.1.0', compatibility: 'verified' }, probe: { selectors: { '.bg-background': true }, variables: {}, supportsBackdropFilter: true, sessionId: 'convo-live' }, session: null }),
        status: async () => ({ state: 'ready', message: '已连接', host: null, probe: null, session: null }),
        getTelemetryState: async () => mock.telemetry,
        setTelemetryMode: async () => mock.telemetry,
        setTelemetryTarget: async () => mock.telemetry,
        getUsageDashboard: async (opts) => opts?.rangeType === 'today' ? mock.dashboardToday : mock.dashboardWeek,
        getUsageHeatmap: async (opts) => opts?.metric === 'cost' ? mock.heatmapCost : mock.heatmapTokens,
        getUsageAnomalies: async () => mock.anomalies,
        getModelComparison: async (opts) => opts?.sampleSource === 'sessions' ? mock.compSessions : mock.compTasks,
        studioState: async () => ({ document: null, preferences: prefs, notifications: { supportsComplete: true, supportsFailed: true, supportsInterrupted: true, supportsWaiting: true, complete: '支持运行态完成检测', failed: '支持失败与中断提醒', waiting: '支持等待用户检测' }, automation: { mode: 'off', rules: [] }, shortcuts: { registered: {} } }),
        setPreferences: async (next) => { prefs = next; return next; },
        getHistorySettings: async () => ({ enabled: true, retentionDays: 30 }),
        queryHistory: async () => ({ records: [], totalCount: 0, page: 1, pageSize: 15, totalPages: 1, availableModels: [], availableProjects: [], corruptCount: 0, summary: { totalRecords: 0, knownTotalInput: 0, knownTotalOutput: 0, knownTotalCached: 0, missingOutputCount: 0, hasMissingData: false, averageOutputSpeed: null, averageOutputTokens: null, retryCount: null, missingAttemptsCount: 0 } }),
        restoreAllTargets: async () => ({ ok: true }),
        openQuickSwitcher: async () => true,
        onStudioChanged: () => () => {},
        onSystemScheme: () => () => {},
        onPreviewCloseRequested: () => () => {}
      };
    }, payload);

    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await fs.mkdir(path.resolve(__dirname, '../artifacts'), { recursive: true });

    // 1. 实时任务状态：上下文容量监控（实测 + 接近上限 + 手动试算）
    await page.getByRole('button', { name: '实时任务状态', exact: true }).click();
    await page.getByText('825,000 tok', { exact: true }).waitFor();
    await page.getByText('82.5%', { exact: false }).first().waitFor();
    await page.getByText('① 当前请求上下文').waitFor();
    await page.getByText('② 整个会话累计 Token').waitFor();
    await page.screenshot({ path: path.resolve(__dirname, '../artifacts/context-monitor.png'), fullPage: true });

    await page.locator('.context-monitor-card').getByRole('button', { name: '手动试算' }).click();
    await page.getByText('手动试算 · 非实时监控', { exact: true }).waitFor();
    await page.getByLabel('试算模型').selectOption('Claude Sonnet 4.6');
    await page.getByLabel('当前请求非缓存输入').fill('950000');
    await page.getByText('95%', { exact: false }).first().waitFor();

    // 2. 统计分析看板：日/周/月看板
    await page.getByRole('button', { name: '统计分析看板', exact: true }).click();
    await page.getByText('跨日未拆分（无法归属）').waitFor();
    await page.getByText('44,000 Token').waitFor();
    await page.locator('.analytics-shell').getByText('209,200').first().waitFor();
    await page.getByText('对比 上周', { exact: false }).waitFor();
    await page.screenshot({ path: path.resolve(__dirname, '../artifacts/usage-dashboard.png'), fullPage: true });

    await page.getByRole('button', { name: '今天', exact: true }).click();
    await page.getByText('对比 昨天', { exact: false }).waitFor();
    await page.getByRole('button', { name: '按项目', exact: true }).click();
    await page.getByRole('cell', { name: 'hermes' }).waitFor();

    // 3. 消耗热力图与异常提醒
    await page.getByRole('tab', { name: /热力图与异常提醒/ }).click();
    await page.getByText('已观测为零 (2)').waitFor();
    await page.getByText('单位时间高消耗突增').waitFor();
    await page.locator('.heatmap-cell.has-usage').last().click();
    await page.getByText('sess-alpha-0').first().waitFor();
    await page.screenshot({ path: path.resolve(__dirname, '../artifacts/usage-heatmap-anomalies.png'), fullPage: true });

    await page.getByRole('button', { name: 'API 等效费用', exact: true }).click();
    await page.getByText('单位：USD').waitFor();

    // 4. 模型实际表现对比
    await page.getByRole('tab', { name: /模型实际表现对比/ }).click();
    await page.getByText('已剔除 1 条模拟记录').waitFor();
    await page.getByText('50% / 50%').waitFor();
    await page.getByText('无可靠终态 · 重试率 —').waitFor();
    await page.waitForTimeout(220);
    await page.screenshot({ path: path.resolve(__dirname, '../artifacts/model-comparison.png'), fullPage: true });

    // 5. 连接与兼容页：完成 / 中断 / 需要用户操作提醒开关
    await page.getByRole('button', { name: '连接与兼容', exact: true }).click();
    await page.getByText('完成任务时提醒').waitFor();
    await page.getByText('任务中断时提醒').waitFor();
    await page.getByText('需要用户操作时提醒').waitFor();

    // 6. 窄屏布局检查（无横向溢出）
    await page.getByRole('button', { name: '统计分析看板', exact: true }).click();
    await page.setViewportSize({ width: 780, height: 1000 });
    assert.equal(await page.locator('.analytics-shell').evaluate(e => e.scrollWidth <= e.clientWidth), true);

    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
});
