const test = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { documentFromLegacy } = require('../core/theme-schema.cjs');
const { DEFAULT_APPEARANCE } = require('../core/theme.cjs');
const { buildDocumentCSS } = require('../core/theme-css.cjs');
const { buildVerificationPlan, verifyExpression, compareObservation } = require('../core/apply-verification.cjs');
const { applyExpression, restoreExpression } = require('../core/runtime.cjs');

test('document application settles host transitions and restores original transition rules', async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`<style>
      body { color:rgb(10,10,12); transition:color 60s linear; }
      .agy-shell, aside, .bg-card, [data-testid="agent-input-box"] {
        transition:all 60s linear; width:400px; min-height:40px;
        background:white; border-radius:0px;
      }
      #unrelated { transition:transform 2s linear; }
    </style><div id="root"><main class="agy-shell bg-background">
      <aside data-testid="conversation-list-sidebar"></aside>
      <div class="bg-card"></div><div data-testid="agent-input-box"></div>
      <button id="unrelated">Control</button>
    </main></div>`);
    const original = await page.evaluate(() => ({
      body: getComputedStyle(document.body).transition,
      shell: getComputedStyle(document.querySelector('.agy-shell')).transition
    }));
    const document = documentFromLegacy({ schemaVersion: 1, themeId: 'graphite', appearance: DEFAULT_APPEARANCE });
    const built = buildDocumentCSS(document);
    const plan = buildVerificationPlan(built.resolved);
    await page.evaluate(applyExpression(built.css, 'transition-test'));
    // No sleep or animation-frame dependency: this must work while backgrounded.
    const observation = await page.evaluate(verifyExpression(plan, 'transition-test'));
    assert.equal(await page.evaluate(expression => {
      const result = eval(expression);
      return !!result && typeof result.then !== 'function';
    }, verifyExpression(plan, 'transition-test')), true);
    const verdict = compareObservation(plan, observation);
    assert.equal(verdict.status, 'verified', JSON.stringify(verdict));
    assert.equal(await page.locator('#unrelated').evaluate(e => getComputedStyle(e).transitionProperty), 'transform');
    assert.equal(await page.evaluate(restoreExpression('transition-test')), true);
    assert.deepEqual(await page.evaluate(() => ({
      body: getComputedStyle(document.body).transition,
      shell: getComputedStyle(document.querySelector('.agy-shell')).transition
    })), original);
    assert.equal(await page.locator('#anti-face-runtime-theme-v1').count(), 0);
  } finally { await browser.close(); }
});

test('an unavailable verification rolls back instead of claiming an applied theme', async () => {
  const { ThemeService } = require('../desktop/theme-service.cjs');
  const { SELECTORS, VARIABLES } = require('../core/runtime.cjs');
  const host = { installed: true, version: 'test', fingerprint: 'test-hash' };
  let owner = null;
  const client = { close() {}, evaluate: async expression => {
    if (expression.includes('selectors:')) return { title: 'Test - Antigravity', supportsBackdropFilter: true,
      selectors: Object.fromEntries(SELECTORS.map(s => [s, true])), variables: Object.fromEntries(VARIABLES.map(s => [s, true])), sessionId: owner };
    if (expression.includes('const plan = ')) return owner ? null : {
      kind: 'anti-face-verify', checks: [{ id: 'owned-style', state: 'missing', ownerMatch: false, rules: 0 }]
    };
    if (expression.includes('style.textContent')) {
      owner = expression.match(/owner = "([^"]+)"/)[1];
      return { sessionId: owner, rules: 10 };
    }
    if (expression.includes('s.remove()')) { owner = null; return true; }
    return owner;
  } };
  const service = new ThemeService({ inspectHost: async () => host, discoverEndpoint: async () => ({ port: 1234 }),
    getJSON: async () => [{ id: 'test', type: 'page', url: 'https://127.0.0.1:1234', webSocketDebuggerUrl: 'ws://127.0.0.1:1234/devtools/page/test' }],
    connect: async () => client, manifest: { adapters: [{ id: 'test', platform: process.platform, status: 'ready', verifiedHosts: [host] }] }
  });
  const document = documentFromLegacy({ schemaVersion: 1, themeId: 'graphite', appearance: DEFAULT_APPEARANCE });
  await assert.rejects(service.applyDocument(document, 'test', { verify: true }), error => error.code === 'VERIFY_FAILED');
  assert.equal(owner, null);
  assert.equal(service.session, null);
  assert.equal(service.status.state, 'ready');
  await service.dispose();
});
