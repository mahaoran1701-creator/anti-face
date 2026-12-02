import React, { useEffect, useState } from 'react';
import { BarChart3, Calculator, Coins, Download, Gauge, RotateCcw } from 'lucide-react';
import pricing from '../../shared/api-pricing.json';
import { estimateCost, isPresetExpired, normalizeUsage, recordSample, sampleSummary } from '../../core/usage-insights.cjs';
import type { Prices, Sample } from '../../core/usage-insights.cjs';
import type { TelemetryState } from '../types';

const STORAGE_KEY = 'anti-face-usage-calculator-v1';
const defaults = { preset: 'custom', input: null as number | null, cached: null as number | null, output: null as number | null,
  currency: 'USD', exchange: null as number | null, budget: null as number | null, copies: 100 };
function loadPreferences(): typeof defaults {
  try {
    const value = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
    const result = { ...defaults };
    for (const key of ['input', 'cached', 'output', 'exchange', 'budget', 'copies'] as const) {
      const n = value?.[key];
      if (typeof n === 'number' && Number.isFinite(n) && n >= 0) result[key] = n;
    }
    if (['USD', 'CNY', 'TWD'].includes(value?.currency)) result.currency = value.currency;
    if (value?.preset === 'custom' || pricing.presets.some(p => p.id === value?.preset)) result.preset = value.preset;
    return result;
  } catch { return { ...defaults }; }
}
const number = (value: number | null, digits = 0) => value === null || !Number.isFinite(value) ? '—' : value.toLocaleString('zh-CN', { maximumFractionDigits: digits });
const dollars = (value: number | null) => value === null || !Number.isFinite(value) ? '—' : `$${value.toLocaleString('en-US', { minimumFractionDigits: 4, maximumFractionDigits: 6 })}`;
const percentage = (value: number | null) => value === null ? '—' : `${number(value, 1)}%`;

function NumericField({ label, value, onChange, integer = false }: { label: string; value: number | null; onChange: (value: number | null) => void; integer?: boolean }) {
  return <label className="usage-field"><span>{label}</span><input type="number" min="0" step={integer ? '1' : 'any'} value={value ?? ''}
    onChange={e => { const n = e.target.valueAsNumber; onChange(Number.isFinite(n) && n >= 0 && (!integer || Number.isSafeInteger(n)) ? n : null); }} /></label>;
}
function Metric({ label, value, hint }: { label: string; value: React.ReactNode; hint?: string }) {
  return <div className="usage-metric"><span>{label}</span><strong>{value}</strong>{hint && <small>{hint}</small>}</div>;
}

export function UsageInsightsPanel({ telemetry, onOpenAnalytics }: { telemetry: TelemetryState | null; onOpenAnalytics?: (tab: 'dashboard' | 'heatmap' | 'models') => void }) {
  const [prefs, setPrefs] = useState(loadPreferences);
  const [storageNotice, setStorageNotice] = useState('');
  const [mode, setMode] = useState<'live' | 'manual'>('live');
  const [manual, setManual] = useState({ inputTokens: null as number | null, cachedInputTokens: null as number | null, outputTokens: null as number | null, reasoningTokens: null as number | null });
  const [samples, setSamples] = useState<Sample[]>([]);
  const [exportNotice, setExportNotice] = useState('');
  const scope = telemetry ? JSON.stringify([telemetry.metrics.provenance, telemetry.metrics.targetId,
    telemetry.taskState.conversationId, telemetry.metrics.usageScope === 'conversation' ? 'conversation' : telemetry.taskState.taskId]) : '';
  const observedOutput = telemetry?.metrics.totalOutput ?? telemetry?.metrics.outputTokens;
  const observedTime = Date.parse(telemetry?.metrics.lastUpdated || '');
  const stale = !!telemetry?.metrics.isStale;
  useEffect(() => {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs)); setStorageNotice(''); }
    catch { setStorageNotice('无法保存价格设置；本次使用仍然有效。'); }
  }, [prefs]);
  useEffect(() => {
    if (!scope) { setSamples([]); return; }
    setSamples(old => {
      const scoped = old.filter(item => item.scope === scope);
      if (stale || observedOutput == null || !Number.isFinite(observedTime)) return scoped.length === old.length ? old : scoped;
      return recordSample(scoped, { scope, time: observedTime, output: observedOutput });
    });
  }, [scope, observedOutput, observedTime, stale]);
  const input = mode === 'manual' ? manual : telemetry?.metrics || {};
  const usage = normalizeUsage(input);
  const preset = pricing.presets.find(p => p.id === prefs.preset);
  const expired = !!preset && isPresetExpired(preset);
  const prices: Prices = expired ? { input: null, cached: null, output: null } : prefs;
  const cost = estimateCost(input, prices);
  const chartSamples = samples.filter(item => item.scope === scope);
  const trend = sampleSummary(chartSamples);
  const peak = Math.max(1, ...trend.intervals.map(item => item.speed));
  const budgetPercent = prefs.budget && cost.total !== null ? cost.total / prefs.budget * 100 : null;
  const comparisons = pricing.presets.filter(p => !isPresetExpired(p)).map(p => ({ preset: p, cost: estimateCost(input, p) }));
  const ranking = comparisons.filter(row => row.cost.total !== null).sort((a, b) => a.cost.total! - b.cost.total!);
  const cheapest = ranking[0]?.cost.total ?? null;
  const patch = (value: Partial<typeof defaults>) => setPrefs(old => ({ ...old, ...value }));
  const updatePrice = (key: keyof Prices, value: number | null) => patch({ preset: 'custom', [key]: value });
  const localCost = cost.total !== null && prefs.exchange !== null && prefs.exchange > 0 ? cost.total * prefs.exchange : null;
  const exportSnapshot = () => {
    try {
      // Export only numeric aggregates and the chosen scenario; never prompts, titles or paths.
      const blob = new Blob([JSON.stringify({ schemaVersion: 1, exportedAt: new Date().toISOString(),
        source: mode === 'manual' ? 'manual' : telemetry?.capabilities.provenance || 'unavailable',
        usageScope: mode === 'manual' ? 'manual' : telemetry?.metrics.usageScope || 'unknown', stale: mode === 'live' && stale,
        usage, prices, selectedPricing: prefs.preset, estimateUSD: cost,
        exchange: { currency: prefs.currency, unitsPerUSD: prefs.exchange },
        priceCheckedAt: pricing.checkedAt, sourceURL: preset?.source || null,
        exclusions: ['cache writes', 'cache storage', 'tools', 'taxes', 'subscription charges'],
        observedUpdateRates: trend.intervals }, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob), anchor = document.createElement('a');
      anchor.href = url; anchor.download = 'anti-face-usage-estimate.json'; anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setExportNotice('用量与估算快照已导出。');
    } catch { setExportNotice('导出失败，请重试。'); }
  };
  return <section className="usage-insights" aria-label="Token 与 API 费用分析">
    <div className="usage-heading"><div><span className="usage-eyebrow">USAGE & COST LAB</span><h3><Coins size={20} /> Token 与 API 费用分析</h3>
      <p>查看用量结构，按你选择的 API 单价折算成本。</p></div>
      <button className="secondary-button" onClick={exportSnapshot}><Download size={14} /> 导出估算快照</button></div>
    <div className="usage-toolbar"><div className="usage-segments" aria-label="用量来源">
      <button aria-pressed={mode === 'live'} onClick={() => setMode('live')}>宿主观测</button>
      <button aria-pressed={mode === 'manual'} onClick={() => setMode('manual')}>手动试算</button>
    </div><span className="usage-badge">{mode === 'manual' ? '手动假设用量' : telemetry?.capabilities.provenance === 'fixture' ? '模拟数据 · 非真实消耗' : telemetry ? `${telemetry.metrics.usageScope === 'conversation' ? '会话累计' : '观测用量'}${stale ? ' · 已过期' : ''}` : '尚无宿主数据'}</span></div>
    {mode === 'live' && <p className="usage-note">观测模型：{telemetry?.metrics.model || '未知'} · 项目：{telemetry?.metrics.project || '未知'} · 数据更新：{Number.isFinite(observedTime) ? new Date(observedTime).toLocaleString() : '暂无有效统计'}。多窗口目标可在“实时任务状态”切换。</p>}
    {mode === 'manual' && <div className="usage-form usage-manual">
      <NumericField label="非缓存输入 Token" value={manual.inputTokens} integer onChange={n => setManual(v => ({ ...v, inputTokens: n }))} />
      <NumericField label="缓存读取 Token" value={manual.cachedInputTokens} integer onChange={n => setManual(v => ({ ...v, cachedInputTokens: n }))} />
      <NumericField label="输出 Token（含推理）" value={manual.outputTokens} integer onChange={n => setManual(v => ({ ...v, outputTokens: n }))} />
      <NumericField label="其中推理 Token（可选）" value={manual.reasoningTokens} integer onChange={n => setManual(v => ({ ...v, reasoningTokens: n }))} />
    </div>}
    <div className="usage-metrics">
      <Metric label="总用量（不重复计数）" value={number(usage.total)} hint="非缓存输入 + 缓存输入 + 输出" />
      <Metric label="缓存输入占比" value={percentage(usage.cachePercent)} hint={`${number(usage.cached)} / ${number(usage.totalInput)} 输入 Token`} />
      <Metric label="可见输出 Token" value={number(usage.visible)} hint="输出减去推理；推理未知则留空" />
      <Metric label="推理占输出比例" value={percentage(usage.reasoningPercent)} hint={`${number(usage.reasoning)} 推理 Token，已含在输出中`} />
    </div>
    {usage.invalidReasoning && <p role="alert" className="usage-warning">推理 Token 大于总输出，暂不计算可见输出与推理比例。</p>}

    <div className="usage-section-title"><Calculator size={17} /><h4>API 价格与预算</h4><span>USD / 100 万 Token</span></div>
    <div className="usage-form">
      <label className="usage-field usage-preset"><span>折算价格方案（手动选择）</span><select value={prefs.preset} onChange={e => {
        const selected = pricing.presets.find(p => p.id === e.target.value);
        if (selected) patch({ preset: selected.id, input: selected.input, cached: selected.cached, output: selected.output });
        else patch({ preset: 'custom', input: null, cached: null, output: null });
      }}><option value="custom">自定义单价</option>{pricing.presets.map(p => <option key={p.id} value={p.id} disabled={isPresetExpired(p)}>{p.name}{isPresetExpired(p) ? '（已过期）' : ''}</option>)}</select></label>
      <NumericField label="非缓存输入单价" value={prefs.input} onChange={n => updatePrice('input', n)} />
      <NumericField label="缓存读取单价" value={prefs.cached} onChange={n => updatePrice('cached', n)} />
      <NumericField label="输出单价（含推理）" value={prefs.output} onChange={n => updatePrice('output', n)} />
    </div>
    <p className="usage-note">手动选择的是折算场景，不会更改宿主模型，也不表示该会话只使用了这一模型。价格核对日期：{pricing.checkedAt}。
      {preset ? <> <a href={preset.source} target="_blank" rel="noreferrer">官方价格依据</a> · {preset.note}</> : ' 自定义价格由你填写。'}</p>
    {expired && <p role="alert" className="usage-warning">此价格方案已过有效期，估算已暂停。请选择有效方案或填写新单价。</p>}
    {cost.missing.length > 0 && <p className="usage-note">总额暂不可计算：请补齐输入、缓存、输出用量和对应单价；确认为零的项目请填 0。已知项目仍单独展示。</p>}
    <div className="usage-metrics usage-costs">
      <Metric label="API 等效费用估算" value={dollars(cost.total)} hint={mode === 'live' && stale ? '基于过期快照；不代表当前账单' : '仅当前这份用量，不叠加轮询快照'} />
      <Metric label="缓存读取节省 / 差额" value={dollars(cost.savings)} hint={`相对同量按普通输入计价 · ${percentage(cost.savingsPercent)}`} />
      <Metric label="假设全部输入不命中缓存" value={dollars(cost.withoutCache)} hint="同量输出，全部输入按非缓存单价" />
      <Metric label="已知项目小计" value={dollars(cost.subtotal)} hint={cost.missing.length ? '缺少项目，不能当作完整总额' : '已取得三类 Token 的计价结果'} />
    </div>
    <div className="usage-breakdown" aria-label="费用明细">
      {([['input', '非缓存输入'], ['cached', '缓存读取'], ['output', '输出（含推理）']] as const).map(([key, label]) =>
        <div key={key}><span>{label}</span><span>{number(usage[key])} Token × {dollars(prices[key])} / 1M</span><strong>{dollars(cost.costs[key])}</strong></div>)}
    </div>
    <div className="usage-form usage-planning">
      <NumericField label="这份用量的预算（USD）" value={prefs.budget} onChange={n => patch({ budget: n })} />
      <label className="usage-field"><span>显示折算币种</span><select value={prefs.currency} onChange={e => patch({ currency: e.target.value, exchange: null })}><option>USD</option><option>CNY</option><option>TWD</option></select></label>
      {prefs.currency !== 'USD' && <NumericField label={`手动汇率：1 USD = ? ${prefs.currency}`} value={prefs.exchange} onChange={n => patch({ exchange: n })} />}
      <NumericField label="同等用量重复份数（情景估算）" value={prefs.copies} integer onChange={n => patch({ copies: n ?? 0 })} />
    </div>
    <div className="usage-planning-results">
      <span>预算使用：<strong>{percentage(budgetPercent)}</strong>{budgetPercent !== null && budgetPercent >= 100 && ' · 已达到预算'}</span>
      <span>{number(prefs.copies)} 份等效用量：<strong>{dollars(cost.total === null ? null : cost.total * prefs.copies)}</strong></span>
      {prefs.currency !== 'USD' && <span>{prefs.currency} 折算：<strong>{localCost === null ? '请填写有效汇率' : `${number(localCost, 4)} ${prefs.currency}`}</strong>（自填汇率）</span>}
    </div>
    {budgetPercent !== null && <progress className="usage-budget" aria-label="预算使用比例" value={Math.min(100, budgetPercent)} max="100" />}
    <p className="usage-note">这是 API 等效成本，不是 Antigravity 订阅账单。只计算非缓存输入、缓存读取、输出；不含缓存写入/存储、工具、搜索、图像/音频附加费、税费与折扣。跨模型对比假设 Token 数相同，实际分词与效果会不同。</p>

    <div className="usage-section-title"><BarChart3 size={17} /><h4>同量用量的模型费用对比</h4></div>
    <div className="usage-table-scroll"><table className="usage-table"><thead><tr><th>折算模型</th><th>输入 / 缓存 / 输出单价</th><th>等效费用（USD）</th><th>相对最低估算</th></tr></thead><tbody>
      {comparisons.map(({ preset: p, cost: c }) => <tr key={p.id}><td>{p.name}</td><td>{p.input} / {p.cached} / {p.output}</td><td>{dollars(c.total)}</td><td>{c.total === null || !cheapest ? '—' : `${number(c.total / cheapest, 2)}×`}</td></tr>)}
    </tbody></table></div>

    <div className="usage-section-title"><Gauge size={17} /><h4>统计更新与速率趋势</h4><button className="usage-text-button" onClick={() => setSamples([])}><RotateCcw size={13} /> 清空本页采样</button></div>
    {mode === 'manual' && <p className="usage-note">以下速度仍来自宿主观测，与上方手动试算用量独立。</p>}
    <div className="usage-metrics">
      <Metric label="宿主平均输出速率" value={`${number(telemetry?.metrics.averageSpeedToks ?? null, 1)} tok/s`} hint={telemetry?.metrics.usageScope === 'conversation' ? '会话输出 / 会话时长，含工具与等待' : '按宿主可用区间计算'} />
      <Metric label="每分钟平均输出" value={`${number(telemetry?.metrics.averageSpeedToks == null ? null : telemetry.metrics.averageSpeedToks * 60, 1)} tok/min`} hint="平均速率换算，不是峰值或实时流速" />
      <Metric label="观测期间新增输出" value={number(trend.delta)} hint={`${chartSamples.length} 个有效统计快照 · 本页内存保存`} />
      <Metric label="统计更新区间峰值" value={`${number(trend.peak, 1)} tok/s`} hint="累计计数的更新速率；不是模型瞬时生成速度" />
    </div>
    {trend.intervals.length > 0 ? <div className="usage-chart"><svg viewBox="0 0 720 150" role="img" aria-label="累计统计更新速率柱状图" preserveAspectRatio="none">
      {[30, 70, 110].map(y => <line key={y} x1="0" x2="720" y1={y} y2={y} stroke="currentColor" opacity="0.1" />)}
      {trend.intervals.map((point, index) => { const width = 720 / trend.intervals.length; const height = point.speed / peak * 120; return <rect key={`${point.time}-${index}`} x={index * width + 1} y={140 - height} width={Math.max(1, width - 3)} height={Math.max(1, height)} rx="2" fill="var(--accent)"><title>{new Date(point.time).toLocaleTimeString()} · {number(point.speed, 2)} tok/s · +{point.delta} Token / {number(point.seconds, 1)} 秒</title></rect>; })}
    </svg><div><span>{new Date(chartSamples[0].time).toLocaleTimeString()}</span><span>{new Date(chartSamples.at(-1)!.time).toLocaleTimeString()}</span></div></div>
      : <p className="usage-empty">至少需要两个时间不同的有效累计快照才生成曲线。无逐 Token 流式时间戳时，不绘制虚构的生成速度曲线。</p>}
    <p className="usage-note">采样按数据来源、窗口和会话隔离；切换会话、计数回退或时间回退会重置。最多保存 60 个观测快照，不写入磁盘。</p>
    {(storageNotice || exportNotice) && <p role="status" className="usage-note">{storageNotice || exportNotice}</p>}
    {onOpenAnalytics && (
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, paddingTop: 8, borderTop: '1px solid var(--line)' }}>
        <button type="button" className="secondary-button" onClick={() => onOpenAnalytics('dashboard')}>日 / 周 / 月用量看板 →</button>
        <button type="button" className="secondary-button" onClick={() => onOpenAnalytics('heatmap')}>消耗热力图与异常提醒 →</button>
        <button type="button" className="secondary-button" onClick={() => onOpenAnalytics('models')}>模型实际表现对比 →</button>
      </div>
    )}
  </section>;
}
