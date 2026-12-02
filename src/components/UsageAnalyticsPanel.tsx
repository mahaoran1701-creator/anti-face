import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  BarChart3,
  Bell,
  Calendar,
  Flame,
  GitCompare,
  Info,
  RefreshCw,
  ShieldAlert
} from 'lucide-react';
import pricing from '../../shared/api-pricing.json';
import { isPresetExpired } from '../../core/usage-insights.cjs';
import type {
  HeatmapCell,
  ModelComparisonResult,
  UsageAnomaly,
  UsageDashboardResult,
  UsageHeatmapResult
} from '../../core/usage-analytics.cjs';

type AnalyticsTab = 'dashboard' | 'heatmap' | 'models';

const fmtNum = (val: number | null | undefined, digits = 0) =>
  val == null || !Number.isFinite(val)
    ? '—'
    : val.toLocaleString('zh-CN', { maximumFractionDigits: digits });

const fmtUsd = (val: number | null | undefined) =>
  val == null || !Number.isFinite(val)
    ? '—'
    : `$${val.toLocaleString('en-US', { minimumFractionDigits: 4, maximumFractionDigits: 6 })}`;

const fmtPct = (val: number | null | undefined) =>
  val == null || !Number.isFinite(val) ? '—' : `${fmtNum(val, 1)}%`;

function todayTaipeiStr() {
  const shifted = new Date(Date.now() + 8 * 3600 * 1000);
  return shifted.toISOString().slice(0, 10);
}

function heatCellColor(cell: HeatmapCell, maxValue: number): string | undefined {
  if (cell.status !== 'has_usage' || cell.value == null || maxValue <= 0) return undefined;
  const ratio = Math.min(1, Math.max(0.08, cell.value / maxValue));
  if (ratio < 0.25) return 'rgba(197, 219, 168, 0.24)';
  if (ratio < 0.5) return 'rgba(197, 219, 168, 0.45)';
  if (ratio < 0.75) return 'rgba(152, 195, 121, 0.68)';
  return 'rgba(197, 219, 168, 0.92)';
}

function anomalyRuleLabel(ruleType: UsageAnomaly['ruleType']) {
  if (ruleType === 'spike_rate') return '单位时间高消耗突增';
  if (ruleType === 'sustained_high') return '持续高消耗';
  if (ruleType === 'cache_drop') return '缓存命中率明显下降';
  return ruleType;
}

export function UsageAnalyticsPanel({
  initialTab = 'dashboard',
  onOpenHistory,
  onOpenConnection,
  onOpenCalculator
}: {
  initialTab?: AnalyticsTab;
  onOpenHistory?: () => void;
  onOpenConnection?: () => void;
  onOpenCalculator?: () => void;
}) {
  const [tab, setTab] = useState<AnalyticsTab>(initialTab);
  useEffect(() => { setTab(initialTab); }, [initialTab]);

  // 各子视图独立的时间范围与筛选状态
  const [dashRange, setDashRange] = useState<'today' | 'week' | 'month' | 'custom'>('week');
  const [heatRange, setHeatRange] = useState<'today' | '7d' | 'week' | 'month' | 'custom'>('7d');
  const [modelRange, setModelRange] = useState<'all' | 'today' | 'week' | 'month' | '7d' | '30d' | 'custom'>('all');
  const [startDate, setStartDate] = useState<string>(todayTaipeiStr);
  const [endDate, setEndDate] = useState<string>(todayTaipeiStr);
  const [modelFilter, setModelFilter] = useState<string>('all');
  const [projectFilter, setProjectFilter] = useState<string>('all');
  const [sessionFilter, setSessionFilter] = useState<string>('all');
  const [groupBy, setGroupBy] = useState<'model' | 'project' | 'session'>('model');
  const [pricingChoice, setPricingChoice] = useState<string>('matched');

  // 热力图状态
  const [heatMetric, setHeatMetric] = useState<'tokens' | 'cost'>('tokens');
  const [selectedCell, setSelectedCell] = useState<HeatmapCell | null>(null);

  // 模型对比状态
  const [sampleSource, setSampleSource] = useState<'tasks' | 'sessions'>('tasks');
  const [categoryFilter, setCategoryFilter] = useState<string>('all');
  const [sortBy, setSortBy] = useState<'sampleCount' | 'durationMean' | 'speedMean' | 'costPer1mOutput'>('sampleCount');

  // 数据状态
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dashboard, setDashboard] = useState<(UsageDashboardResult & { historyEnabled: boolean; telemetryMode: string }) | null>(null);
  const [heatmap, setHeatmap] = useState<(UsageHeatmapResult & { historyEnabled: boolean; telemetryMode: string }) | null>(null);
  const [anomalyState, setAnomalyState] = useState<{ anomalies: UsageAnomaly[]; historyEnabled: boolean; telemetryMode: string; notificationStatus?: any } | null>(null);
  const [comparison, setComparison] = useState<(ModelComparisonResult & { sampleSource: string; historyEnabled: boolean; telemetryMode: string }) | null>(null);
  const [selectedDayKey, setSelectedDayKey] = useState<string | null>(null);

  const selectedPreset = pricing.presets.find(p => p.id === pricingChoice && !isPresetExpired(p)) || null;
  const pricingOptions = selectedPreset
    ? {
        pricingMode: 'override',
        overridePrices: { input: selectedPreset.input, cached: selectedPreset.cached, output: selectedPreset.output },
        overrideLabel: selectedPreset.name
      }
    : { pricingMode: 'matched' };

  const loadCurrentTab = async () => {
    if (!window.antiFace) return;
    setLoading(true);
    setError(null);
    try {
      const activeRange = tab === 'dashboard' ? dashRange : tab === 'heatmap' ? heatRange : modelRange;
      const baseOpts = {
        rangeType: activeRange,
        startDate: activeRange === 'custom' ? startDate : null,
        endDate: activeRange === 'custom' ? endDate : null,
        model: modelFilter,
        project: projectFilter,
        sessionId: sessionFilter,
        groupBy,
        ...pricingOptions
      };
      if (tab === 'dashboard') {
        const res = await window.antiFace.getUsageDashboard(baseOpts);
        setDashboard(res);
      } else if (tab === 'heatmap') {
        const [hm, an] = await Promise.all([
          window.antiFace.getUsageHeatmap({ ...baseOpts, metric: heatMetric }),
          window.antiFace.getUsageAnomalies()
        ]);
        setHeatmap(hm);
        setAnomalyState(an);
        setSelectedCell(prev => {
          if (!prev) return null;
          const row = hm.rows.find(r => r.dateKey === prev.dateKey);
          return row?.cells.find(c => c.hour === prev.hour) || null;
        });
      } else {
        const res = await window.antiFace.getModelComparison({
          rangeType: modelRange,
          startDate: modelRange === 'custom' ? startDate : null,
          endDate: modelRange === 'custom' ? endDate : null,
          project: projectFilter,
          taskCategory: categoryFilter,
          sampleSource,
          sortBy,
          ...pricingOptions
        });
        setComparison(res);
      }
    } catch (err: any) {
      setError(err?.message || '读取统计分析数据失败');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadCurrentTab();
  }, [tab, dashRange, heatRange, modelRange, startDate, endDate, modelFilter, projectFilter, sessionFilter, groupBy, pricingChoice, heatMetric, sampleSource, categoryFilter, sortBy]);

  if (!window.antiFace) {
    return (
      <section className="analytics-card" aria-label="统计分析看板">
        <div className="empty-state">
          <Info size={24} style={{ margin: '0 auto 12px' }} />
          <p>日/周/月用量看板、消耗热力图与模型表现对比需要桌面版 Anti Face 读取本地持久化统计。</p>
          {onOpenCalculator && (
            <button type="button" className="secondary-button" onClick={onOpenCalculator} style={{ marginTop: 10 }}>
              使用单次手动费用试算
            </button>
          )}
        </div>
      </section>
    );
  }

  const historyDisabled =
    (tab === 'dashboard' && dashboard && !dashboard.historyEnabled) ||
    (tab === 'heatmap' && heatmap && !heatmap.historyEnabled) ||
    (tab === 'models' && comparison && !comparison.historyEnabled);

  const isFixtureMode =
    (tab === 'dashboard' && dashboard?.telemetryMode === 'fixture') ||
    (tab === 'heatmap' && heatmap?.telemetryMode === 'fixture') ||
    (tab === 'models' && comparison?.telemetryMode === 'fixture');

  const activeDayDetail = dashboard?.dailySeries.find(d => d.dateKey === selectedDayKey) || null;
  const maxDayTokens = dashboard ? Math.max(1, ...dashboard.dailySeries.map(d => d.totalTokens)) : 1;

  const availModels = dashboard?.availableFilters.models || [];
  const availProjects = (tab === 'models' ? comparison?.availableProjects : dashboard?.availableFilters.projects) || [];
  const availSessions = dashboard?.availableFilters.sessions || [];

  return (
    <section className="analytics-shell" aria-label="统计分析看板">
      <div className="analytics-subtabs">
        <div className="usage-segments" role="tablist" aria-label="统计分析子视图">
          <button type="button" role="tab" aria-selected={tab === 'dashboard'} aria-pressed={tab === 'dashboard'} onClick={() => setTab('dashboard')}>
            <BarChart3 size={13} style={{ marginRight: 5, verticalAlign: 'middle' }} />日 / 周 / 月看板
          </button>
          <button type="button" role="tab" aria-selected={tab === 'heatmap'} aria-pressed={tab === 'heatmap'} onClick={() => setTab('heatmap')}>
            <Flame size={13} style={{ marginRight: 5, verticalAlign: 'middle' }} />热力图与异常提醒
          </button>
          <button type="button" role="tab" aria-selected={tab === 'models'} aria-pressed={tab === 'models'} onClick={() => setTab('models')}>
            <GitCompare size={13} style={{ marginRight: 5, verticalAlign: 'middle' }} />模型实际表现对比
          </button>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span className="usage-badge">时区：Asia/Taipei · 周一起始</span>
          <button type="button" className="secondary-button" onClick={() => void loadCurrentTab()} disabled={loading}>
            <RefreshCw size={13} className={loading ? 'animate-spin' : ''} /> 刷新
          </button>
        </div>
      </div>

      {historyDisabled && (
        <div className="analytics-banner warn" role="status">
          <span>
            本地历史记录当前<strong>未开启</strong>（Anti Face 不会擅自开启历史记录）。开启后才会写入分日增量账本与热力图观测；以下仅展示此前已保存的数据（如有）。
          </span>
          {onOpenHistory && (
            <button type="button" className="secondary-button" onClick={onOpenHistory}>
              前往「本地历史与趋势」设置
            </button>
          )}
        </div>
      )}

      {isFixtureMode && (
        <div className="analytics-banner warn" role="status">
          <span>当前实时遥测处于<strong>模拟数据 (Fixture)</strong> 模式：看板、热力图、异常提醒与模型对比均严格隔离，不混入模拟数据，也不会触发正式系统通知。</span>
        </div>
      )}

      {error && (
        <div className="analytics-banner warn" role="alert">
          <span>{error}</span>
        </div>
      )}

      {/* ==================== 1. 日 / 周 / 月用量看板 ==================== */}
      {tab === 'dashboard' && (
        <div className="analytics-card">
          <div className="analytics-toolbar">
            <div className="theme-filters" style={{ margin: 0 }} aria-label="时间范围">
              {([['today', '今天'], ['week', '本周'], ['month', '本月'], ['custom', '自定义']] as const).map(([val, label]) => (
                <button key={val} type="button" className={dashRange === val ? 'active' : ''} onClick={() => setDashRange(val)}>
                  {label}
                </button>
              ))}
            </div>

            <div className="analytics-filters">
              {dashRange === 'custom' && (
                <>
                  <label style={{ fontSize: 11, color: 'var(--muted)' }}>
                    起 <input aria-label="开始日期" type="date" value={startDate} onChange={e => setStartDate(e.target.value)} />
                  </label>
                  <label style={{ fontSize: 11, color: 'var(--muted)' }}>
                    止 <input aria-label="结束日期" type="date" value={endDate} onChange={e => setEndDate(e.target.value)} />
                  </label>
                </>
              )}
              <select aria-label="按模型筛选" value={modelFilter} onChange={e => setModelFilter(e.target.value)}>
                <option value="all">所有模型</option>
                {availModels.map(m => <option key={m} value={m}>{m}</option>)}
              </select>
              <select aria-label="按项目筛选" value={projectFilter} onChange={e => setProjectFilter(e.target.value)}>
                <option value="all">所有项目</option>
                {availProjects.map(p => <option key={p} value={p}>{p}</option>)}
              </select>
              <select aria-label="按会话筛选" value={sessionFilter} onChange={e => setSessionFilter(e.target.value)}>
                <option value="all">所有会话</option>
                {availSessions.map(s => <option key={s} value={s}>{s.slice(0, 12)}</option>)}
              </select>
              <select aria-label="看板计价方案" value={pricingChoice} onChange={e => setPricingChoice(e.target.value)}>
                <option value="matched">按已知模型官方价匹配</option>
                {pricing.presets.filter(p => !isPresetExpired(p)).map(p => (
                  <option key={p.id} value={p.id}>统一折算：{p.name}</option>
                ))}
              </select>
            </div>
          </div>

          {dashboard && (
            <>
              <div className="analytics-banner info">
                <span>
                  统计周期：<strong>{dashboard.bounds.label}</strong> · {dashboard.comparison.note}
                </span>
                {dashboard.summary.missingTokenEntries > 0 && (
                  <span>另有 {dashboard.summary.missingTokenEntries} 条记录缺少部分 Token 字段，未计作 0</span>
                )}
              </div>

              {dashboard.unattributable.entryCount > 0 && (
                <div className="analytics-banner warn" role="status">
                  <div>
                    <strong>跨日未拆分（无法归属）：</strong>
                    共有 {dashboard.unattributable.reliableSessions} 个跨日会话合计{' '}
                    <strong>{fmtNum(dashboard.unattributable.totalTokens)} Token</strong>{' '}
                    因跨越多个自然日且缺少中间分时快照，未算入“今天”或单日柱状图：
                    <span style={{ marginLeft: 6 }}>
                      {dashboard.unattributable.sessions.slice(0, 4).map(s =>
                        `${s.convoId?.slice(0, 8) || '会话'} (${s.spanStartDay || '?'}~${s.spanEndDay || '?'}, ${fmtNum(s.totalTokens)})`
                      ).join('；')}
                      {dashboard.unattributable.sessions.length > 4 ? ` 等 ${dashboard.unattributable.sessions.length} 项` : ''}
                    </span>
                  </div>
                </div>
              )}

              <div className="analytics-kpis">
                <div className="analytics-kpi">
                  <span>非缓存输入 Token</span>
                  <strong>{fmtNum(dashboard.summary.inputTokens)}</strong>
                  <small>独立计费输入，不含缓存读取</small>
                </div>
                <div className="analytics-kpi">
                  <span>缓存输入 Token</span>
                  <strong>{fmtNum(dashboard.summary.cachedInputTokens)}</strong>
                  <small>总输入 {fmtNum(dashboard.summary.totalInput)}</small>
                </div>
                <div className="analytics-kpi">
                  <span>输出 Token（含推理）</span>
                  <strong>{fmtNum(dashboard.summary.outputTokens)}</strong>
                  <small>已包含推理 Token，不重复相加</small>
                </div>
                <div className="analytics-kpi">
                  <span>其中推理 Token</span>
                  <strong>{fmtNum(dashboard.summary.reasoningTokens)}</strong>
                  <small>仅作结构参考，不二次计入总计</small>
                </div>
                <div className="analytics-kpi" style={{ borderColor: '#c5dba833', background: '#c5dba809' }}>
                  <span>总 Token（去重合并）</span>
                  <strong style={{ color: 'var(--accent)' }}>{fmtNum(dashboard.summary.totalTokens)}</strong>
                  <small className="analytics-delta neutral">
                    {dashboard.comparison.status === 'ok' && dashboard.comparison.deltaTokens != null
                      ? `较上期 ${dashboard.comparison.deltaTokens >= 0 ? '+' : ''}${fmtNum(dashboard.comparison.deltaTokens)} (${dashboard.comparison.deltaTokensPercent != null ? `${dashboard.comparison.deltaTokensPercent > 0 ? '+' : ''}${dashboard.comparison.deltaTokensPercent}%` : '基数为0'})`
                      : dashboard.comparison.status === 'insufficient_previous'
                        ? '上期样本不足'
                        : '—'}
                  </small>
                </div>
                <div className="analytics-kpi">
                  <span>缓存命中率</span>
                  <strong>{fmtPct(dashboard.summary.cacheRate)}</strong>
                  <small>
                    {dashboard.comparison.status === 'ok' && dashboard.comparison.deltaCacheRatePoints != null
                      ? `较上期 ${dashboard.comparison.deltaCacheRatePoints >= 0 ? '+' : ''}${dashboard.comparison.deltaCacheRatePoints} pct`
                      : '缓存 / (输入 + 缓存)'}
                  </small>
                </div>
                <div className="analytics-kpi">
                  <span>API 等效费用</span>
                  <strong>{fmtUsd(dashboard.summary.costUsd)}</strong>
                  <small>
                    {dashboard.summary.costPartial
                      ? '部分模型无内置单价，仅为已知模型合计'
                      : dashboard.summary.costUsd == null && dashboard.summary.totalTokens > 0
                        ? '所选模型无内置官方单价，可切换统一折算方案'
                        : '非订阅账单'}
                  </small>
                </div>
                <div className="analytics-kpi">
                  <span>可靠请求 / 会话数</span>
                  <strong>{fmtNum(dashboard.summary.reliableRequests)} / {fmtNum(dashboard.summary.reliableSessions)}</strong>
                  <small>
                    {dashboard.summary.requestMissingEntries > 0
                      ? `${dashboard.summary.requestMissingEntries} 条缺少请求轮数增量`
                      : '仅统计去重后有效记录'}
                  </small>
                </div>
              </div>

              {/* 按日期趋势图 */}
              <div>
                <div className="usage-section-title" style={{ borderTop: 0, paddingTop: 0 }}>
                  <Calendar size={16} />
                  <h4>按日期用量趋势（Asia/Taipei）</h4>
                  <span>点击柱状图查看单日明细</span>
                </div>
                {dashboard.dailySeries.length > 0 ? (
                  <div className="analytics-chart-box">
                    <svg className="analytics-chart-svg" viewBox="0 0 720 165" role="img" aria-label="按日期用量趋势柱状图" preserveAspectRatio="none">
                      {[35, 80, 125].map(y => (
                        <line key={y} x1="0" x2="720" y1={y} y2={y} stroke="currentColor" opacity="0.1" />
                      ))}
                      {dashboard.dailySeries.map((day, idx) => {
                        const colW = 720 / dashboard.dailySeries.length;
                        const barW = Math.min(44, Math.max(4, colW - 8));
                        const barX = idx * colW + (colW - barW) / 2;
                        const h = day.totalTokens > 0 ? Math.max(4, (day.totalTokens / maxDayTokens) * 125) : (day.hasData ? 2 : 0);
                        const isSel = selectedDayKey === day.dateKey;
                        return (
                          <g key={day.dateKey} style={{ cursor: 'pointer' }} onClick={() => setSelectedDayKey(day.dateKey)}>
                            <rect
                              x={barX}
                              y={145 - h}
                              width={barW}
                              height={Math.max(1, h)}
                              rx="3"
                              fill={day.hasData ? (isSel ? '#e5c07b' : 'var(--accent)') : 'rgba(255,255,255,0.08)'}
                              opacity={day.hasData ? 0.9 : 0.45}
                            >
                              <title>{`${day.dateKey} · ${day.hasData ? `${fmtNum(day.totalTokens)} Token · 费用 ${fmtUsd(day.costUsd)} · ${day.reliableSessions} 会话` : '无观测数据'}`}</title>
                            </rect>
                            {dashboard.dailySeries.length <= 14 && (
                              <text x={barX + barW / 2} y="160" textAnchor="middle" fill="currentColor" opacity="0.45" fontSize="9">
                                {day.dateKey.slice(5)}
                              </text>
                            )}
                          </g>
                        );
                      })}
                    </svg>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 10, color: 'var(--muted)', paddingTop: 6 }}>
                      <span>{dashboard.dailySeries[0].dateKey}</span>
                      <span>{dashboard.dailySeries.length} 天</span>
                      <span>{dashboard.dailySeries[dashboard.dailySeries.length - 1].dateKey}</span>
                    </div>
                  </div>
                ) : (
                  <p className="usage-empty">当前范围暂无日期趋势。</p>
                )}
                {activeDayDetail && (
                  <div className="analytics-banner" style={{ marginTop: 10 }}>
                    <span>
                      <strong>{activeDayDetail.dateKey}</strong>：
                      {activeDayDetail.hasData
                        ? `总计 ${fmtNum(activeDayDetail.totalTokens)} Token（非缓存 ${fmtNum(activeDayDetail.inputTokens)} / 缓存 ${fmtNum(activeDayDetail.cachedInputTokens)} / 输出 ${fmtNum(activeDayDetail.outputTokens)} / 推理 ${fmtNum(activeDayDetail.reasoningTokens)}）· 费用 ${fmtUsd(activeDayDetail.costUsd)} · ${activeDayDetail.reliableSessions} 会话`
                        : '该日无观测数据'}
                    </span>
                  </div>
                )}
              </div>

              {/* 分组表 */}
              <div>
                <div className="usage-section-title">
                  <BarChart3 size={16} />
                  <h4>分组统计明细</h4>
                  <div className="usage-segments" aria-label="看板分组方式" style={{ marginLeft: 'auto' }}>
                    {([['model', '按模型'], ['project', '按项目'], ['session', '按会话']] as const).map(([g, label]) => (
                      <button key={g} type="button" aria-pressed={groupBy === g} onClick={() => setGroupBy(g)}>
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
                {dashboard.groupedRows.length > 0 ? (
                  <div className="usage-table-scroll">
                    <table className="usage-table">
                      <thead>
                        <tr>
                          <th>{groupBy === 'model' ? '模型' : groupBy === 'project' ? '项目' : '会话 ID'}</th>
                          <th>会话数</th>
                          <th>请求数</th>
                          <th>非缓存输入</th>
                          <th>缓存输入</th>
                          <th>输出（含推理）</th>
                          <th>推理</th>
                          <th>总 Token</th>
                          <th>缓存率</th>
                          <th>等效费用</th>
                        </tr>
                      </thead>
                      <tbody>
                        {dashboard.groupedRows.map(row => (
                          <tr key={row.key}>
                            <td title={row.fullKey}>{row.label}</td>
                            <td>{fmtNum(row.reliableSessions)}</td>
                            <td>{fmtNum(row.reliableRequests)}</td>
                            <td>{fmtNum(row.inputTokens)}</td>
                            <td>{fmtNum(row.cachedInputTokens)}</td>
                            <td>{fmtNum(row.outputTokens)}</td>
                            <td>{fmtNum(row.reasoningTokens)}</td>
                            <td><strong>{fmtNum(row.totalTokens)}</strong></td>
                            <td>{fmtPct(row.cacheRate)}</td>
                            <td>{fmtUsd(row.costUsd)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <p className="usage-empty">当前筛选条件下暂无已归属记录。</p>
                )}
              </div>
            </>
          )}
        </div>
      )}

      {/* ==================== 2. 消耗热力图与异常提醒 ==================== */}
      {tab === 'heatmap' && (
        <div className="analytics-card">
          <div className="analytics-toolbar">
            <div className="theme-filters" style={{ margin: 0 }} aria-label="热力图时间范围">
              {([['today', '今天'], ['7d', '近 7 天'], ['week', '本周'], ['month', '本月'], ['custom', '自定义']] as const).map(([val, label]) => (
                <button key={val} type="button" className={heatRange === val ? 'active' : ''} onClick={() => setHeatRange(val)}>
                  {label}
                </button>
              ))}
            </div>
            <div className="analytics-filters">
              <div className="usage-segments" aria-label="热力图指标切换">
                <button type="button" aria-pressed={heatMetric === 'tokens'} onClick={() => setHeatMetric('tokens')}>Token 用量</button>
                <button type="button" aria-pressed={heatMetric === 'cost'} onClick={() => setHeatMetric('cost')}>API 等效费用</button>
              </div>
              {heatRange === 'custom' && (
                <>
                  <input aria-label="热力图开始日期" type="date" value={startDate} onChange={e => setStartDate(e.target.value)} />
                  <input aria-label="热力图结束日期" type="date" value={endDate} onChange={e => setEndDate(e.target.value)} />
                </>
              )}
              <select aria-label="热力图计价方案" value={pricingChoice} onChange={e => setPricingChoice(e.target.value)}>
                <option value="matched">按已知模型官方价匹配</option>
                {pricing.presets.filter(p => !isPresetExpired(p)).map(p => (
                  <option key={p.id} value={p.id}>统一折算：{p.name}</option>
                ))}
              </select>
            </div>
          </div>

          {heatmap && (
            <>
              <div className="heatmap-legend">
                <span>范围：<strong>{heatmap.bounds.label}</strong></span>
                <span>单位：<strong>{heatmap.unit}</strong></span>
                <span className="heatmap-legend-item"><i className="heatmap-swatch heatmap-cell no-data" /> 没有数据 ({heatmap.stats.noDataCount})</span>
                <span className="heatmap-legend-item"><i className="heatmap-swatch heatmap-cell observed-zero">0</i> 已观测为零 ({heatmap.stats.observedZeroCount})</span>
                <span className="heatmap-legend-item"><i className="heatmap-swatch" style={{ background: 'rgba(197, 219, 168, 0.24)' }} /> 低</span>
                <span className="heatmap-legend-item"><i className="heatmap-swatch" style={{ background: 'rgba(152, 195, 121, 0.68)' }} /> 中</span>
                <span className="heatmap-legend-item"><i className="heatmap-swatch" style={{ background: 'rgba(197, 219, 168, 0.92)' }} /> 高 ({heatmap.stats.hasUsageCount} 活跃格)</span>
              </div>

              {heatmap.unplaced.entryCount > 0 && (
                <div className="analytics-banner warn">
                  <span>
                    另有 {heatmap.unplaced.sessions} 个会话合计 {fmtNum(heatmap.unplaced.totalTokens)} Token 为跨小时/跨日基线快照，未拆分至单个小时格，已避免强行归零点。
                  </span>
                </div>
              )}

              <div className="analytics-heatmap-wrap">
                <div className="analytics-heatmap-grid" role="grid" aria-label="按日期与小时消耗热力图">
                  <div className="heatmap-hour-head">日期 / 时</div>
                  {Array.from({ length: 24 }, (_, h) => (
                    <div key={h} className="heatmap-hour-head">{String(h).padStart(2, '0')}</div>
                  ))}
                  {heatmap.rows.map(row => (
                    <React.Fragment key={row.dateKey}>
                      <div className="heatmap-day-label">{row.dateKey}</div>
                      {row.cells.map(cell => {
                        const isSel = selectedCell?.dateKey === cell.dateKey && selectedCell?.hour === cell.hour;
                        const bg = heatCellColor(cell, heatmap.maxValue);
                        const cls = [
                          'heatmap-cell',
                          cell.status === 'no_data' ? 'no-data' : cell.status === 'observed_zero' ? 'observed-zero' : 'has-usage',
                          isSel ? 'selected' : ''
                        ].filter(Boolean).join(' ');
                        const titleText = cell.status === 'no_data'
                          ? `${cell.dateKey} ${String(cell.hour).padStart(2, '0')}:00 · 没有观测数据`
                          : cell.status === 'observed_zero'
                            ? `${cell.dateKey} ${String(cell.hour).padStart(2, '0')}:00 · 已观测为零`
                            : `${cell.dateKey} ${String(cell.hour).padStart(2, '0')}:00 · ${fmtNum(cell.totalTokens)} Token · ${fmtUsd(cell.costUsd)}`;
                        return (
                          <button
                            key={`${cell.dateKey}-${cell.hour}`}
                            type="button"
                            className={cls}
                            style={bg ? { background: bg } : undefined}
                            title={titleText}
                            aria-label={titleText}
                            onClick={() => setSelectedCell(cell)}
                            onMouseEnter={() => setSelectedCell(cell)}
                          >
                            {cell.status === 'observed_zero' ? '0' : ''}
                          </button>
                        );
                      })}
                    </React.Fragment>
                  ))}
                </div>
              </div>

              {selectedCell && (
                <div className="heatmap-inspector" aria-label="热力图单元格明细">
                  <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', gap: 8, fontSize: 12 }}>
                    <strong>
                      {selectedCell.dateKey} {String(selectedCell.hour).padStart(2, '0')}:00–{String(selectedCell.hour).padStart(2, '0')}:59 (Asia/Taipei)
                    </strong>
                    <span className="usage-badge">
                      {selectedCell.status === 'has_usage' ? '有消耗' : selectedCell.status === 'observed_zero' ? '已观测为零' : '没有数据'}
                    </span>
                  </div>
                  {selectedCell.status === 'has_usage' ? (
                    <>
                      <div style={{ fontSize: 12, color: 'var(--muted)' }}>
                        总计 <strong>{fmtNum(selectedCell.totalTokens)} Token</strong>（非缓存输入 {fmtNum(selectedCell.inputTokens)} / 缓存 {fmtNum(selectedCell.cachedInputTokens)} / 输出 {fmtNum(selectedCell.outputTokens)} / 推理 {fmtNum(selectedCell.reasoningTokens)}）
                        · API 等效费用{' '}
                        <strong>
                          {selectedCell.costUsd != null
                            ? fmtUsd(selectedCell.costUsd)
                            : selectedCell.costSubtotalUsd != null
                              ? `已知小计 ${fmtUsd(selectedCell.costSubtotalUsd)}（缺项未计完整）`
                              : '未知'}
                        </strong>
                        {selectedCell.hasMissingFields && '（含缺失 Token 分类）'}
                        {selectedCell.hasUnpricedTokens && selectedCell.costUsd == null && !selectedCell.costSubtotalUsd && '（含无单价或缺失项）'}
                      </div>
                      {selectedCell.breakdown.length > 0 && (
                        <div className="usage-table-scroll">
                          <table className="usage-table">
                            <thead>
                              <tr><th>会话</th><th>模型</th><th>项目</th><th>总 Token</th><th>等效费用</th></tr>
                            </thead>
                            <tbody>
                              {selectedCell.breakdown.map((b, i) => (
                                <tr key={`${b.convoId}-${i}`}>
                                  <td>{b.convoId.slice(0, 12)}</td>
                                  <td>{b.model}</td>
                                  <td>{b.project}</td>
                                  <td>{fmtNum(b.totalTokens)}</td>
                                  <td>
                                    {b.costUsd != null
                                      ? fmtUsd(b.costUsd)
                                      : b.costSubtotalUsd != null
                                        ? `小计 ${fmtUsd(b.costSubtotalUsd)}（不完整）`
                                        : '未知'}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </>
                  ) : (
                    <p className="usage-note">
                      {selectedCell.status === 'observed_zero'
                        ? '该时段内已连接并观测到会话，但累计增量确认为 0 Token。'
                        : '该时段未连接或未记录到任何观测信号，与“观测为零”严格区分。'}
                    </p>
                  )}
                </div>
              )}
            </>
          )}

          {/* 异常消耗提醒 */}
          <div className="usage-section-title">
            <ShieldAlert size={16} />
            <h4>异常消耗提醒</h4>
            {onOpenConnection && (
              <button type="button" className="usage-text-button" onClick={onOpenConnection}>
                <Bell size={13} /> 管理通知与静音设置
              </button>
            )}
          </div>
          <div className="analytics-banner info">
            <span>
              检测规则：① 单小时消耗 ≥ 基线 3× 且 ≥ 50k Token（基线 ≥ 5 小时）；② 连续 3 小时 ≥ 基线 2× 且 ≥ 30k/h；③ 缓存命中率较基线下降 ≥ 30 个百分点（输入 ≥ 20k）。规则冷却 30 分钟且去重；模拟数据不触发系统通知；不自动停止宿主任务。
            </span>
            <span>
              通知状态：{anomalyState?.notificationStatus?.safeMode
                ? '安全模式已抑制'
                : anomalyState?.notificationStatus?.prefs?.onUsageAnomaly
                  ? (anomalyState?.notificationStatus?.prefs?.quietEnabled ? '已启用（受静音时段约束）' : '已启用')
                  : '系统弹窗默认关闭'}
            </span>
          </div>

          {anomalyState && anomalyState.anomalies.length > 0 ? (
            <div className="anomaly-list">
              {anomalyState.anomalies.map((a, idx) => (
                <div key={a.id || `${a.dedupeKey}-${idx}`} className={`anomaly-item ${a.severity === 'critical' ? 'critical' : ''}`}>
                  <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', gap: 8 }}>
                    <strong>
                      <AlertTriangle size={13} style={{ verticalAlign: 'middle', marginRight: 5 }} />
                      {anomalyRuleLabel(a.ruleType)}
                      {a.isHistorical && <span style={{ marginLeft: 8, fontSize: 10, color: 'var(--muted)', fontWeight: 400 }}>[历史回填 · 未弹窗]</span>}
                    </strong>
                    <span style={{ color: 'var(--muted)' }}>{a.taipeiTime}</span>
                  </div>
                  <div>观测值：<strong>{a.observedLabel}</strong> · 基线/阈值：{a.baselineLabel}</div>
                  <div style={{ color: 'var(--muted)' }}>
                    触发原因：{a.reason}
                    {(a.scope?.model || a.scope?.project) && ` · 来源：${a.scope.model || '未知模型'} / ${a.scope.project || '未知项目'}`}
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <p className="usage-empty">当前没有已记录的异常消耗事件。</p>
          )}
        </div>
      )}

      {/* ==================== 3. 模型实际表现对比 ==================== */}
      {tab === 'models' && (
        <div className="analytics-card">
          <div className="analytics-toolbar">
            <div className="analytics-filters">
              <div className="usage-segments" aria-label="样本来源切换">
                <button type="button" aria-pressed={sampleSource === 'tasks'} onClick={() => setSampleSource('tasks')}>任务 / 轮次记录</button>
                <button type="button" aria-pressed={sampleSource === 'sessions'} onClick={() => setSampleSource('sessions')}>会话聚合统计</button>
              </div>
              <select aria-label="模型对比时间范围" value={modelRange} onChange={e => setModelRange(e.target.value as any)}>
                <option value="all">全部真实记录</option>
                <option value="today">今天</option>
                <option value="week">本周</option>
                <option value="month">本月</option>
                <option value="7d">近 7 天</option>
                <option value="30d">近 30 天</option>
                <option value="custom">自定义范围</option>
              </select>
              {modelRange === 'custom' && (
                <>
                  <input aria-label="模型对比开始日期" type="date" value={startDate} onChange={e => setStartDate(e.target.value)} />
                  <input aria-label="模型对比结束日期" type="date" value={endDate} onChange={e => setEndDate(e.target.value)} />
                </>
              )}
              <select aria-label="对比项目筛选" value={projectFilter} onChange={e => setProjectFilter(e.target.value)}>
                <option value="all">所有项目</option>
                {availProjects.map(p => <option key={p} value={p}>{p}</option>)}
              </select>
              <select aria-label="任务分类筛选" value={categoryFilter} onChange={e => setCategoryFilter(e.target.value)}>
                <option value="all">所有可用分类</option>
                {(comparison?.availableCategories || []).map(c => <option key={c} value={c}>{c}</option>)}
              </select>
              <select aria-label="排序依据" value={sortBy} onChange={e => setSortBy(e.target.value as any)}>
                <option value="sampleCount">按样本数排序</option>
                <option value="durationMean">按平均耗时排序</option>
                <option value="speedMean">按平均速度排序</option>
                <option value="costPer1mOutput">按单位输出成本排序</option>
              </select>
            </div>
          </div>

          {comparison && (
            <>
              <div className="analytics-banner info">
                <span>
                  比较范围：<strong>{comparison.bounds.label}</strong> · 样本来源：<strong>{comparison.sampleSource === 'tasks' ? '任务/轮次明细' : '独立会话聚合'}</strong> · 真实有效样本 <strong>{comparison.totalRealRecords}</strong> 条
                  {comparison.excludedFixtureCount > 0 && `（已剔除 ${comparison.excludedFixtureCount} 条模拟记录）`}
                </span>
                <span>{comparison.methodologyNote}</span>
              </div>

              {comparison.models.length > 0 ? (
                <div className="usage-table-scroll">
                  <table className="usage-table">
                    <thead>
                      <tr>
                        <th>模型与覆盖提示</th>
                        <th>样本数</th>
                        <th>耗时 平均 / P50 / P95</th>
                        <th>首响应间隔 平均 / P50 / P95</th>
                        <th>全程平均速度</th>
                        <th>输入 / 缓存 / 输出</th>
                        <th>历史等效费用 & 单位产出成本</th>
                        <th>可靠终态 成功 / 失败 / 重试率</th>
                      </tr>
                    </thead>
                    <tbody>
                      {comparison.models.map(m => (
                        <tr key={m.model}>
                          <td style={{ whiteSpace: 'normal', minWidth: 200 }}>
                            <strong>{m.model}</strong>
                            {m.warnings.length > 0 && (
                              <div className="model-warning-pills">
                                {m.warnings.map((w, i) => <span key={i} className="model-warning-pill">{w}</span>)}
                              </div>
                            )}
                          </td>
                          <td>{m.sampleCount}</td>
                          <td>
                            {m.duration.validCount > 0
                              ? `${fmtNum(m.duration.mean, 1)}s / ${fmtNum(m.duration.p50, 1)}s / ${fmtNum(m.duration.p95, 1)}s`
                              : '未知'}
                            <div style={{ fontSize: 10, color: 'var(--muted)' }}>有效 {m.duration.validCount} 条</div>
                          </td>
                          <td>
                            {m.latency.validCount > 0
                              ? `${fmtNum(m.latency.mean)} / ${fmtNum(m.latency.p50)} / ${fmtNum(m.latency.p95)} ms`
                              : '未知'}
                            <div style={{ fontSize: 10, color: 'var(--muted)' }}>有效 {m.latency.validCount} 条</div>
                          </td>
                          <td title={m.speed.note}>
                            {m.speed.validCount > 0 ? `${fmtNum(m.speed.mean, 1)} tok/s` : '未知'}
                            <div style={{ fontSize: 10, color: 'var(--muted)' }}>含等待/工具 ({m.speed.validCount} 条)</div>
                          </td>
                          <td>
                            <div>{fmtNum(m.tokens.totalInput)} / {fmtNum(m.tokens.totalCached)} / {fmtNum(m.tokens.totalOutput)}</div>
                            <div style={{ fontSize: 10, color: 'var(--muted)' }}>缓存率 {fmtPct(m.tokens.cacheRate)}</div>
                          </td>
                          <td>
                            <div>{fmtUsd(m.cost.totalCostUsd)}</div>
                            <div style={{ fontSize: 10, color: 'var(--muted)' }}>
                              {m.cost.costPer1mOutputUsd != null ? `${fmtUsd(m.cost.costPer1mOutputUsd)} / 1M 输出` : '单位产出成本未知'}
                            </div>
                          </td>
                          <td>
                            {m.outcomes.reliableTerminalCount > 0 ? (
                              <div>
                                {fmtPct(m.outcomes.successRate)} / {fmtPct(m.outcomes.failureRate)}
                                <div style={{ fontSize: 10, color: 'var(--muted)' }}>
                                  可靠终态 {m.outcomes.reliableTerminalCount} 条 · 重试率 {fmtPct(m.outcomes.retryRate)}
                                </div>
                              </div>
                            ) : (
                              <div>
                                未知
                                <div style={{ fontSize: 10, color: 'var(--muted)' }}>
                                  无可靠终态 · 重试率 {fmtPct(m.outcomes.retryRate)}
                                </div>
                              </div>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <p className="usage-empty">当前筛选范围内暂无真实历史记录可供对比。</p>
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
}
