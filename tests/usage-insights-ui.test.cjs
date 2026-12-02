const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const { chromium } = require('playwright');

test('usage UI: manual calculation, budget, FX, persistence, export and narrow layout', { timeout: 40000 }, async () => {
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
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, acceptDownloads: true });
    const errors = []; page.on('pageerror', e => errors.push(e.message));
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.getByRole('button', { name: 'Token 与费用', exact: true }).click();
    await page.getByRole('button', { name: '手动试算', exact: true }).click();
    await page.getByLabel('非缓存输入 Token', { exact: true }).fill('1000000');
    await page.getByLabel('缓存读取 Token', { exact: true }).fill('2000000');
    await page.getByLabel('输出 Token（含推理）', { exact: true }).fill('1000000');
    await page.getByLabel('其中推理 Token（可选）', { exact: true }).fill('400000');
    await page.getByLabel('折算价格方案（手动选择）').selectOption('claude-sonnet-4-6');
    const metric = title => page.locator('.usage-metric').filter({ has: page.locator('span', { hasText: title }) }).locator('strong');
    await page.waitForFunction(() => document.querySelector('.usage-costs .usage-metric strong')?.textContent === '$18.6000');
    assert.equal(await metric('可见输出 Token').textContent(), '600,000');
    assert.equal(await metric('缓存读取节省 / 差额').textContent(), '$5.4000');
    await page.getByLabel('这份用量的预算（USD）').fill('10');
    assert.equal(await page.getByRole('progressbar', { name: '预算使用比例' }).getAttribute('value'), '100');
    await page.getByText('已达到预算', { exact: false }).waitFor();
    await page.getByLabel('显示折算币种').selectOption('TWD');
    await page.getByLabel('手动汇率：1 USD = ? TWD').fill('32');
    await page.getByText('595.2 TWD', { exact: false }).waitFor();
    await fs.mkdir(path.resolve(__dirname, '../artifacts'), { recursive: true });
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: path.resolve(__dirname, '../artifacts/usage-insights.png'), fullPage: true });
    assert.equal(await page.locator('.action-bar').count(), 0);
    const downloaded = page.waitForEvent('download');
    await page.getByRole('button', { name: '导出估算快照' }).click();
    const download = await downloaded;
    const exported = JSON.parse(await fs.readFile(await download.path(), 'utf8'));
    assert.equal(exported.source, 'manual');
    assert.equal(exported.estimateUSD.total, 18.6);
    assert.equal(exported.usage.total, 4e6);
    assert.equal(exported.usage.visible, 6e5);
    assert.equal('targetTitle' in exported, false);
    await page.reload();
    await page.getByRole('button', { name: 'Token 与费用', exact: true }).click();
    assert.equal(await page.getByLabel('非缓存输入单价', { exact: true }).inputValue(), '3');
    assert.equal(await page.getByLabel('显示折算币种').inputValue(), 'TWD');
    assert.equal(await page.locator('.usage-costs .usage-metric strong').first().textContent(), '—');
    await page.setViewportSize({ width: 780, height: 1000 });
    assert.equal(await page.locator('.usage-insights').evaluate(e => e.scrollWidth <= e.clientWidth), true);
    await page.setViewportSize({ width: 1440, height: 1000 });
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
});
