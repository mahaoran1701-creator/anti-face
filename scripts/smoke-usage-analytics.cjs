const { _electron: electron } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

(async () => {
  const root = path.resolve(__dirname, '..');
  const userData = await fs.mkdtemp(path.join(os.tmpdir(), 'anti-face-analytics-smoke-'));
  const telemetryDir = path.join(userData, 'telemetry-fixture');
  await fs.mkdir(telemetryDir, { recursive: true });

  const shiftedNow = new Date(Date.now() + 8 * 3600 * 1000);
  const todayStr = shiftedNow.toISOString().slice(0, 10);
  const yesterdayStr = new Date(Date.now() - 86400000 + 8 * 3600 * 1000).toISOString().slice(0, 10);

  await fs.writeFile(
    path.join(telemetryDir, 'antigravity_stats_cache.json'),
    JSON.stringify({
      sessions: {
        'smoke-same-day': {
          convo_id: 'smoke-same-day',
          model: 'Claude Sonnet 4.6',
          project: 'smoke_proj',
          created_at: `${todayStr} 09:00:00`,
          mtime: Date.parse(`${todayStr}T09:20:00+08:00`) / 1000,
          duration_sec: 120,
          turn_count: 3,
          input_tokens: 10000,
          cached_tokens: 20000,
          output_tokens: 5000,
          thinking_tokens: 1000,
          total_tokens: 35000
        },
        'smoke-cross-day': {
          convo_id: 'smoke-cross-day',
          model: 'Claude Opus 4.6',
          project: 'smoke_proj',
          created_at: `${yesterdayStr} 23:45:00`,
          mtime: Date.parse(`${todayStr}T00:15:00+08:00`) / 1000,
          duration_sec: 200,
          turn_count: 2,
          input_tokens: 4000,
          cached_tokens: 6000,
          output_tokens: 2000,
          thinking_tokens: 0,
          total_tokens: 12000
        }
      }
    }),
    'utf8'
  );

  const env = { ...process.env, ANTI_FACE_TEST_USER_DATA: userData };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ANTI_FACE_DEV_URL;

  let app;
  try {
    app = await electron.launch({
      args: [root],
      cwd: root,
      env,
      timeout: 30000,
      ...(process.env.ANTI_FACE_ELECTRON_PATH ? { executablePath: process.env.ANTI_FACE_ELECTRON_PATH } : {})
    });
    const page = await app.firstWindow();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.waitForFunction(() => !!window.antiFace);

    // 1. 历史记录默认关闭，不擅自开启
    const histSettings = await page.evaluate(() => window.antiFace.getHistorySettings());
    assert.equal(histSettings.enabled, false);
    const dashDisabled = await page.evaluate(() => window.antiFace.getUsageDashboard({ rangeType: 'today' }));
    assert.equal(dashDisabled.historyEnabled, false);
    assert.equal(dashDisabled.summary.totalTokens, 0);

    // 2. 开启历史记录后，校验日看板、跨日隔离、热力图、异常接口与模型对比 IPC
    await page.evaluate(() => window.antiFace.setHistorySettings({ enabled: true }));
    const dashToday = await page.evaluate(() => window.antiFace.getUsageDashboard({ rangeType: 'today' }));
    assert.equal(dashToday.historyEnabled, true);
    assert.equal(dashToday.summary.totalTokens, 35000);
    assert.equal(dashToday.unattributable.totalTokens, 12000);

    const hm = await page.evaluate(() => window.antiFace.getUsageHeatmap({ rangeType: 'today' }));
    assert.equal(hm.rows[0].cells[9].status, 'has_usage');
    assert.equal(hm.rows[0].cells[9].totalTokens, 35000);
    assert.equal(hm.rows[0].cells[8].status, 'no_data');

    const anom = await page.evaluate(() => window.antiFace.getUsageAnomalies());
    assert.ok(Array.isArray(anom.anomalies));

    const comp = await page.evaluate(() => window.antiFace.getModelComparison({ sampleSource: 'sessions' }));
    assert.equal(comp.models.length, 2);
    const sonnet = comp.models.find(m => m.model === 'Claude Sonnet 4.6');
    assert.equal(sonnet.outcomes.successRate, null);

    // 3. 验证 UI 渲染统计分析看板 & 上下文容量监控
    await page.getByRole('button', { name: '统计分析看板', exact: true }).click();
    await page.getByText('35,000').first().waitFor();
    await page.getByRole('button', { name: '实时任务状态', exact: true }).click();
    await page.getByText('上下文容量监控').waitFor();

    // 4. 通知能力包含完成 / 中断 / 等待用户
    const cap = await page.evaluate(() => window.antiFace.notificationCapability());
    assert.equal(cap.supportsInterrupted, true);
    assert.equal(cap.supportsWaiting, true);

    assert.deepEqual(errors, []);
    console.log('PASS: Isolated Electron IPC verification for dashboard, heatmap, anomalies, context monitor, model comparison & task notifications.');
  } finally {
    if (app) await app.close();
    await fs.rm(userData, { recursive: true, force: true }).catch(() => {});
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
