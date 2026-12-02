const { _electron: electron } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

(async () => {
  const root = path.resolve(__dirname, '..');
  const userData = await fs.mkdtemp(path.join(os.tmpdir(), 'anti-face-usage-smoke-'));
  const env = { ...process.env, ANTI_FACE_TEST_USER_DATA: userData };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ANTI_FACE_DEV_URL;
  let app;
  try {
    app = await electron.launch({ args: [root], cwd: root, env, timeout: 30000,
      ...(process.env.ANTI_FACE_ELECTRON_PATH ? { executablePath: process.env.ANTI_FACE_ELECTRON_PATH } : {}) });
    const page = await app.firstWindow();
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    await page.waitForFunction(() => !!window.antiFace);
    await page.evaluate(() => window.antiFace.setTelemetryMode('fixture'));
    await page.getByRole('button', { name: 'Token 与费用', exact: true }).click();
    await page.getByText('模拟数据 · 非真实消耗', { exact: true }).waitFor();
    await page.getByLabel('折算价格方案（手动选择）').selectOption('claude-sonnet-4-6');
    await page.waitForFunction(() => document.querySelector('.usage-costs .usage-metric strong')?.textContent === '$0.011544');
    assert.equal(await page.locator('.action-bar').count(), 0);
    assert.equal(await page.getByText('2,200', { exact: true }).count(), 1);
    await page.getByText('16.2 tok/s', { exact: true }).waitFor();
    await page.getByText('972 tok/min', { exact: true }).waitFor();
    assert.equal(await page.locator('.usage-chart rect').count(), 0);
    // Stub shell calls: verify source links without opening any external application.
    await app.evaluate(({ shell }) => { global.__pricingLinks = []; shell.openExternal = async url => { global.__pricingLinks.push(url); }; });
    await page.getByRole('link', { name: '官方价格依据' }).click();
    await page.waitForTimeout(150);
    assert.deepEqual(await app.evaluate(() => global.__pricingLinks), ['https://platform.claude.com/docs/en/about-claude/pricing']);
    await page.evaluate(() => window.open('https://platform.claude.com.invalid/pricing', '_blank'));
    await page.waitForTimeout(100);
    assert.deepEqual(await app.evaluate(() => global.__pricingLinks), ['https://platform.claude.com/docs/en/about-claude/pricing']);
    await page.evaluate(() => window.antiFace.setTelemetryMode('host'));
    await page.getByText('模拟数据 · 非真实消耗', { exact: true }).waitFor({ state: 'hidden' });
    assert.equal(await page.locator('.usage-costs .usage-metric strong').first().textContent(), '—');
    assert.deepEqual(errors, []);
    console.log('PASS: Electron IPC telemetry, fixture labels, API estimate, speed units, empty chart, pricing link, host reset.');
    console.log(JSON.stringify(await app.evaluate(() => ({ electron: process.versions.electron, chrome: process.versions.chrome }))));
  } finally { if (app) await app.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
