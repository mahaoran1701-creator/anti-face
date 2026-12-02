/**
 * Anti Face - 用量看板、热力图、异常检测、上下文容量监控与模型实际表现对比纯函数模块
 *
 * 严格口径：
 * - 统一使用 Asia/Taipei (UTC+08:00) 日界线，每周以周一 00:00:00 为起始。
 * - inputTokens 与 cachedInputTokens 互斥独立，totalInput = inputTokens + cachedInputTokens。
 * - outputTokens 已包含 reasoningTokens，不重复相加。
 * - 绝不累加连续读取的同一会话累计快照；跨日会话仅按有时间依据的增量分桶，未拆分部分显式标为无法归属。
 * - 绝不混合真实数据与模拟 (fixture) 数据；绝不把缺失字段当成 0；绝不把单步 DONE 当成整任务成功。
 */

const pricingConfig = require('../shared/api-pricing.json');
const modelLimitsConfig = require('../shared/model-context-limits.json');
const { estimateCost, isPresetExpired } = require('./usage-insights.cjs');

const TAIPEI_OFFSET_MS = 8 * 3600 * 1000;
const DAY_MS = 86400 * 1000;

function pad2(n) {
  return String(n).padStart(2, '0');
}

/**
 * 解析时间戳（支持 ISO 字符串、YYYY-MM-DD HH:mm:ss 本地 Taipei 字符串、毫秒数字）
 */
function parseTimestampMs(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  // Antigravity stats cache created_at 形如 "2026-08-29 14:44:06"（无时区，属本机 Asia/Taipei 时间）
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(trimmed)) {
    const ms = Date.parse(trimmed.replace(' ', 'T') + '+08:00');
    return Number.isFinite(ms) ? ms : null;
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const ms = Date.parse(trimmed + 'T00:00:00.000+08:00');
    return Number.isFinite(ms) ? ms : null;
  }
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : null;
}

function toTaipeiParts(ms) {
  if (!Number.isFinite(ms)) return null;
  const shifted = new Date(ms + TAIPEI_OFFSET_MS);
  const year = shifted.getUTCFullYear();
  const month = shifted.getUTCMonth() + 1;
  const day = shifted.getUTCDate();
  const hour = shifted.getUTCHours();
  const minute = shifted.getUTCMinutes();
  const second = shifted.getUTCSeconds();
  const dayOfWeek = shifted.getUTCDay(); // 0=Sun..6=Sat
  const dateKey = `${year}-${pad2(month)}-${pad2(day)}`;
  return { year, month, day, hour, minute, second, dayOfWeek, dateKey, hourKey: `${dateKey} ${pad2(hour)}` };
}

function toTaipeiDateKey(ms) {
  return toTaipeiParts(ms)?.dateKey || null;
}

function toTaipeiHour(ms) {
  const parts = toTaipeiParts(ms);
  return parts ? parts.hour : null;
}

function formatTaipeiTime(ms) {
  const p = toTaipeiParts(ms);
  if (!p) return '未知时间';
  return `${p.dateKey} ${pad2(p.hour)}:${pad2(p.minute)}:${pad2(p.second)} (Asia/Taipei)`;
}

function taipeiDayStartMs(dateKey) {
  if (typeof dateKey !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) return null;
  const ms = Date.parse(`${dateKey}T00:00:00.000+08:00`);
  return Number.isFinite(ms) ? ms : null;
}

function listTaipeiDates(startMs, endMs) {
  const startKey = toTaipeiDateKey(startMs);
  const endKey = toTaipeiDateKey(endMs);
  if (!startKey || !endKey) return [];
  let cursor = taipeiDayStartMs(startKey);
  const end = taipeiDayStartMs(endKey);
  if (cursor == null || end == null || end < cursor) return [];
  const days = [];
  // 有界防止极端非法日期范围 OOM（最多 400 天）
  for (let i = 0; i < 400 && cursor <= end; i++) {
    days.push(toTaipeiDateKey(cursor));
    cursor += DAY_MS;
  }
  return days;
}

/**
 * 计算 Asia/Taipei 时间范围与上一对应比较周期
 * 周起始规则：周一 00:00:00 Asia/Taipei 至周日 23:59:59.999 Asia/Taipei
 */
function getTaipeiPeriodBounds(rangeType = 'today', nowMs = Date.now(), customRange = null) {
  const nowParts = toTaipeiParts(nowMs) || toTaipeiParts(Date.now());
  const todayStart = taipeiDayStartMs(nowParts.dateKey);

  if (rangeType === 'today') {
    const startMs = todayStart;
    const endMs = todayStart + DAY_MS - 1;
    const prevStartMs = startMs - DAY_MS;
    const prevEndMs = startMs - 1;
    return {
      rangeType: 'today',
      timezone: 'Asia/Taipei',
      weekStartsOn: 'monday',
      startMs,
      endMs,
      startDay: nowParts.dateKey,
      endDay: nowParts.dateKey,
      prevStartMs,
      prevEndMs,
      prevStartDay: toTaipeiDateKey(prevStartMs),
      prevEndDay: toTaipeiDateKey(prevEndMs),
      label: `今天 (${nowParts.dateKey})`,
      prevLabel: `昨天 (${toTaipeiDateKey(prevStartMs)})`
    };
  }

  if (rangeType === 'week') {
    const daysSinceMonday = (nowParts.dayOfWeek + 6) % 7;
    const startMs = todayStart - daysSinceMonday * DAY_MS;
    const endMs = startMs + 7 * DAY_MS - 1;
    const prevStartMs = startMs - 7 * DAY_MS;
    const prevEndMs = startMs - 1;
    return {
      rangeType: 'week',
      timezone: 'Asia/Taipei',
      weekStartsOn: 'monday',
      startMs,
      endMs,
      startDay: toTaipeiDateKey(startMs),
      endDay: toTaipeiDateKey(endMs),
      prevStartMs,
      prevEndMs,
      prevStartDay: toTaipeiDateKey(prevStartMs),
      prevEndDay: toTaipeiDateKey(prevEndMs),
      label: `本周（周一至周日 · ${toTaipeiDateKey(startMs)} ~ ${toTaipeiDateKey(endMs)}）`,
      prevLabel: `上周（${toTaipeiDateKey(prevStartMs)} ~ ${toTaipeiDateKey(prevEndMs)}）`
    };
  }

  if (rangeType === 'month') {
    const startMs = Date.UTC(nowParts.year, nowParts.month - 1, 1) - TAIPEI_OFFSET_MS;
    const nextMonthStart = Date.UTC(nowParts.year, nowParts.month, 1) - TAIPEI_OFFSET_MS;
    const endMs = nextMonthStart - 1;
    const prevStartMs = Date.UTC(nowParts.year, nowParts.month - 2, 1) - TAIPEI_OFFSET_MS;
    const prevEndMs = startMs - 1;
    return {
      rangeType: 'month',
      timezone: 'Asia/Taipei',
      weekStartsOn: 'monday',
      startMs,
      endMs,
      startDay: toTaipeiDateKey(startMs),
      endDay: toTaipeiDateKey(endMs),
      prevStartMs,
      prevEndMs,
      prevStartDay: toTaipeiDateKey(prevStartMs),
      prevEndDay: toTaipeiDateKey(prevEndMs),
      label: `本月（${nowParts.year}-${pad2(nowParts.month)}）`,
      prevLabel: `上月（${toTaipeiDateKey(prevStartMs).slice(0, 7)}）`
    };
  }

  if (rangeType === '7d' || rangeType === '30d') {
    const span = rangeType === '7d' ? 7 : 30;
    const startMs = todayStart - (span - 1) * DAY_MS;
    const endMs = todayStart + DAY_MS - 1;
    const prevStartMs = startMs - span * DAY_MS;
    const prevEndMs = startMs - 1;
    return {
      rangeType,
      timezone: 'Asia/Taipei',
      weekStartsOn: 'monday',
      startMs,
      endMs,
      startDay: toTaipeiDateKey(startMs),
      endDay: toTaipeiDateKey(endMs),
      prevStartMs,
      prevEndMs,
      prevStartDay: toTaipeiDateKey(prevStartMs),
      prevEndDay: toTaipeiDateKey(prevEndMs),
      label: `近 ${span} 天（${toTaipeiDateKey(startMs)} ~ ${toTaipeiDateKey(endMs)}）`,
      prevLabel: `前 ${span} 天（${toTaipeiDateKey(prevStartMs)} ~ ${toTaipeiDateKey(prevEndMs)}）`
    };
  }

  // custom range or all fallback
  if (rangeType === 'custom' && customRange?.startDate && customRange?.endDate) {
    let sMs = taipeiDayStartMs(customRange.startDate);
    let eStartMs = taipeiDayStartMs(customRange.endDate);
    if (sMs != null && eStartMs != null) {
      if (eStartMs < sMs) [sMs, eStartMs] = [eStartMs, sMs];
      const endMs = eStartMs + DAY_MS - 1;
      const spanDays = Math.min(366, Math.max(1, Math.round((endMs - sMs + 1) / DAY_MS)));
      const clampedStartMs = endMs - spanDays * DAY_MS + 1;
      const prevStartMs = clampedStartMs - spanDays * DAY_MS;
      const prevEndMs = clampedStartMs - 1;
      return {
        rangeType: 'custom',
        timezone: 'Asia/Taipei',
        weekStartsOn: 'monday',
        startMs: clampedStartMs,
        endMs,
        startDay: toTaipeiDateKey(clampedStartMs),
        endDay: toTaipeiDateKey(endMs),
        prevStartMs,
        prevEndMs,
        prevStartDay: toTaipeiDateKey(prevStartMs),
        prevEndDay: toTaipeiDateKey(prevEndMs),
        label: `自定义（${toTaipeiDateKey(clampedStartMs)} ~ ${toTaipeiDateKey(endMs)}）`,
        prevLabel: `上一等长周期（${toTaipeiDateKey(prevStartMs)} ~ ${toTaipeiDateKey(prevEndMs)}）`
      };
    }
  }

  // Fallback 'all' (last 90 days or all observed)
  const startMs = todayStart - 29 * DAY_MS;
  const endMs = todayStart + DAY_MS - 1;
  return {
    rangeType: 'all',
    timezone: 'Asia/Taipei',
    weekStartsOn: 'monday',
    startMs: null,
    endMs: null,
    startDay: null,
    endDay: null,
    prevStartMs: null,
    prevEndMs: null,
    prevStartDay: null,
    prevEndDay: null,
    label: '全部已观测记录 (Asia/Taipei)',
    prevLabel: null,
    chartStartMs: startMs,
    chartEndMs: endMs
  };
}

function nonNegInt(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
}

function nonNegNum(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function normalizeModelName(name) {
  if (typeof name !== 'string') return '';
  return name
    .replace(/\s*\[模拟数据\]\s*/g, '')
    .replace(/\s*\((High|Low|Thinking|Standard)\)\s*/gi, '')
    .trim()
    .toLowerCase();
}

/**
 * 保守匹配已知官方价格表，绝不对未知模型猜测价格
 */
function resolveModelPricing(model, customPricingConfig = pricingConfig, nowDate = new Date()) {
  const normalized = normalizeModelName(model);
  if (!normalized || normalized === 'unknown') return null;
  const presets = Array.isArray(customPricingConfig?.presets) ? customPricingConfig.presets : [];
  for (const preset of presets) {
    const presetBase = normalizeModelName(preset.name.split('·')[0]);
    const presetIdNorm = preset.id.replace(/-/g, ' ');
    if (normalized === presetBase || normalized === presetIdNorm) {
      if (isPresetExpired(preset, nowDate)) return null;
      return preset;
    }
  }
  return null;
}

function computeEntryCost(usage, options = {}, nowDate = new Date()) {
  const mode = options.pricingMode || 'matched';
  if (mode === 'override' && options.overridePrices) {
    const est = estimateCost(usage, options.overridePrices);
    return {
      total: est.total,
      subtotal: est.subtotal,
      priced: est.total !== null,
      pricingName: options.overrideLabel || '选定参考单价',
      missingReason: est.total === null ? '缺少价格或 Token 项' : null
    };
  }
  const preset = resolveModelPricing(options.model, options.pricingConfig || pricingConfig, nowDate);
  if (!preset) {
    return {
      total: null,
      subtotal: null,
      priced: false,
      pricingName: null,
      missingReason: '该模型无有效内置官方单价'
    };
  }
  const est = estimateCost(usage, preset);
  return {
    total: est.total,
    subtotal: est.subtotal,
    priced: est.total !== null,
    pricingName: preset.name,
    missingReason: est.total === null ? '缺少 Token 项' : null
  };
}

function deduplicateLedgerEntries(entries) {
  if (!Array.isArray(entries)) return [];
  const seenKeys = new Set();
  const result = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    if (entry.kind === 'rebase' || entry.kind === 'observation') continue;
    if (entry.dedupeKey) {
      if (seenKeys.has(entry.dedupeKey)) continue;
      seenKeys.add(entry.dedupeKey);
    }
    result.push(entry);
  }
  return result;
}

function summarizeLedgerSlice(entries, options = {}, nowDate = new Date()) {
  let inputTokens = 0;
  let cachedInputTokens = 0;
  let outputTokens = 0;
  let reasoningTokens = 0;
  let totalTokens = 0;
  let knownTokenEntries = 0;
  let missingTokenEntries = 0;
  let invalidReasoningCount = 0;
  let reliableRequests = 0;
  let requestKnownEntries = 0;
  let requestMissingEntries = 0;
  let costKnownUsd = 0;
  let costPricedEntries = 0;
  let costUnpricedEntries = 0;
  const sessionIds = new Set();

  for (const e of entries) {
    if (e.convoId) sessionIds.add(e.convoId);
    const inp = nonNegInt(e.inputTokens);
    const cac = nonNegInt(e.cachedInputTokens);
    const out = nonNegInt(e.outputTokens);
    const reas = nonNegInt(e.reasoningTokens);

    if (inp != null && cac != null && out != null) {
      inputTokens += inp;
      cachedInputTokens += cac;
      outputTokens += out;
      // reasoning 已包含于 output，不叠加进 outputTokens / totalTokens
      if (reas != null) {
        if (reas <= out) reasoningTokens += reas;
        else invalidReasoningCount++;
      }
      totalTokens += inp + cac + out;
      knownTokenEntries++;
    } else {
      missingTokenEntries++;
    }

    if (Number.isInteger(e.turnDelta) && e.turnDelta >= 0) {
      reliableRequests += e.turnDelta;
      requestKnownEntries++;
    } else if (Number.isInteger(e.turnCount) && e.turnCount >= 0 && e.kind === 'baseline') {
      reliableRequests += e.turnCount;
      requestKnownEntries++;
    } else {
      requestMissingEntries++;
    }

    const cost = computeEntryCost(
      { inputTokens: inp, cachedInputTokens: cac, outputTokens: out, reasoningTokens: reas },
      { ...options, model: e.model },
      nowDate
    );
    if (cost.total !== null) {
      costKnownUsd += cost.total;
      costPricedEntries++;
    } else if (inp != null || cac != null || out != null) {
      costUnpricedEntries++;
    }
  }

  const totalInput = inputTokens + cachedInputTokens;
  const cacheRate = totalInput > 0 ? Number(((cachedInputTokens / totalInput) * 100).toFixed(1)) : null;

  return {
    entryCount: entries.length,
    inputTokens,
    cachedInputTokens,
    totalInput,
    outputTokens,
    reasoningTokens,
    totalTokens,
    cacheRate,
    costUsd: costPricedEntries > 0 ? Number(costKnownUsd.toFixed(6)) : null,
    costPartial: costPricedEntries > 0 && costUnpricedEntries > 0,
    costPricedEntries,
    costUnpricedEntries,
    reliableSessions: sessionIds.size,
    reliableRequests: requestKnownEntries > 0 ? reliableRequests : null,
    requestMissingEntries,
    knownTokenEntries,
    missingTokenEntries,
    invalidReasoningCount
  };
}

function pctChange(curr, prev) {
  if (curr == null || prev == null || !Number.isFinite(curr) || !Number.isFinite(prev)) return null;
  if (prev === 0) return null;
  return Number((((curr - prev) / prev) * 100).toFixed(1));
}

/**
 * 功能 1：日／周／月用量看板聚合
 */
function aggregateUsageDashboard(ledgerEntries = [], options = {}) {
  const nowMs = options.nowMs ?? Date.now();
  const nowDate = new Date(nowMs);
  const provenanceFilter = options.provenance || 'real';
  const bounds = getTaipeiPeriodBounds(options.rangeType || 'today', nowMs, {
    startDate: options.startDate,
    endDate: options.endDate
  });

  // 1. 来源隔离 + 去重
  const deduped = deduplicateLedgerEntries(ledgerEntries)
    .filter(e => (e.provenance || 'real') === provenanceFilter);

  const availableModels = Array.from(new Set(deduped.map(e => e.model).filter(Boolean))).sort();
  const availableProjects = Array.from(new Set(deduped.map(e => e.project).filter(Boolean))).sort();
  const availableSessions = Array.from(new Set(deduped.map(e => e.convoId).filter(Boolean))).sort();

  // 2. 维度筛选
  const filtered = deduped.filter(e => {
    if (options.model && options.model !== 'all' && e.model !== options.model) return false;
    if (options.project && options.project !== 'all' && e.project !== options.project) return false;
    if (options.sessionId && options.sessionId !== 'all' && e.convoId !== options.sessionId) return false;
    return true;
  });

  // 3. 分割当期、上期与跨日无法归属
  const currentEntries = [];
  const prevEntries = [];
  const unattributableEntries = [];

  for (const e of filtered) {
    if (e.attribution === 'cross_day_unsplit') {
      const sDay = e.spanStartDay || e.dayKey;
      const eDay = e.spanEndDay || e.dayKey;
      const overlapsCurrent = !bounds.startDay || !bounds.endDay ||
        (sDay && eDay && eDay >= bounds.startDay && sDay <= bounds.endDay);
      if (overlapsCurrent) unattributableEntries.push(e);
      continue;
    }

    const dayKey = e.dayKey || toTaipeiDateKey(parseTimestampMs(e.occurredAt));
    if (!dayKey) {
      unattributableEntries.push(e);
      continue;
    }
    const normalizedEntry = dayKey === e.dayKey ? e : { ...e, dayKey };

    if (!bounds.startDay || !bounds.endDay) {
      currentEntries.push(normalizedEntry);
    } else if (dayKey >= bounds.startDay && dayKey <= bounds.endDay) {
      currentEntries.push(normalizedEntry);
    } else if (bounds.prevStartDay && bounds.prevEndDay && dayKey >= bounds.prevStartDay && dayKey <= bounds.prevEndDay) {
      prevEntries.push(normalizedEntry);
    }
  }

  const summary = summarizeLedgerSlice(currentEntries, options, nowDate);
  const prevSummary = bounds.prevStartDay ? summarizeLedgerSlice(prevEntries, options, nowDate) : null;
  const unattributableSummary = summarizeLedgerSlice(unattributableEntries, options, nowDate);

  // 4. 环比变化（样本不足明确说明）
  let comparison = null;
  if (!bounds.prevStartDay) {
    comparison = {
      status: 'not_applicable',
      note: '“全部”范围无上一对比周期。',
      deltaTokens: null,
      deltaTokensPercent: null,
      deltaCostUsd: null,
      deltaCostPercent: null,
      deltaCacheRatePoints: null,
      deltaSessions: null
    };
  } else if (!prevSummary || prevSummary.entryCount === 0) {
    comparison = {
      status: 'insufficient_previous',
      note: `${bounds.prevLabel} 无观测记录，样本不足，暂无法对比变化。`,
      deltaTokens: null,
      deltaTokensPercent: null,
      deltaCostUsd: null,
      deltaCostPercent: null,
      deltaCacheRatePoints: null,
      deltaSessions: null
    };
  } else {
    comparison = {
      status: summary.entryCount === 0 ? 'insufficient_current' : 'ok',
      note: summary.entryCount === 0
        ? `当前周期暂无已归属记录（${bounds.prevLabel} 共 ${prevSummary.totalTokens.toLocaleString()} Token）。`
        : `对比 ${bounds.prevLabel}`,
      deltaTokens: summary.totalTokens - prevSummary.totalTokens,
      deltaTokensPercent: pctChange(summary.totalTokens, prevSummary.totalTokens),
      deltaCostUsd: summary.costUsd != null && prevSummary.costUsd != null
        ? Number((summary.costUsd - prevSummary.costUsd).toFixed(6))
        : null,
      deltaCostPercent: pctChange(summary.costUsd, prevSummary.costUsd),
      deltaCacheRatePoints: summary.cacheRate != null && prevSummary.cacheRate != null
        ? Number((summary.cacheRate - prevSummary.cacheRate).toFixed(1))
        : null,
      deltaSessions: summary.reliableSessions - prevSummary.reliableSessions
    };
  }

  // 5. 按日期趋势图
  let chartStartMs = bounds.startMs ?? bounds.chartStartMs;
  let chartEndMs = bounds.endMs ?? bounds.chartEndMs;
  if (bounds.rangeType === 'all' && currentEntries.length > 0) {
    const sortedDays = currentEntries.map(e => e.dayKey).filter(Boolean).sort();
    if (sortedDays.length > 0) {
      chartStartMs = taipeiDayStartMs(sortedDays[0]);
      chartEndMs = taipeiDayStartMs(sortedDays[sortedDays.length - 1]) + DAY_MS - 1;
    }
  }
  const dayKeys = listTaipeiDates(chartStartMs, chartEndMs);
  const byDay = new Map();
  for (const e of currentEntries) {
    if (!byDay.has(e.dayKey)) byDay.set(e.dayKey, []);
    byDay.get(e.dayKey).push(e);
  }
  const dailySeries = dayKeys.map(dateKey => {
    const slice = byDay.get(dateKey) || [];
    const s = summarizeLedgerSlice(slice, options, nowDate);
    return {
      dateKey,
      hasData: slice.length > 0,
      ...s
    };
  });

  // 6. 分组统计（按模型 / 项目 / 会话）
  const groupBy = ['model', 'project', 'session'].includes(options.groupBy) ? options.groupBy : 'model';
  const groupedMap = new Map();
  for (const e of currentEntries) {
    const key = groupBy === 'model'
      ? (e.model || 'unknown')
      : groupBy === 'project'
        ? (e.project || '未知项目')
        : (e.convoId || '未知会话');
    if (!groupedMap.has(key)) groupedMap.set(key, []);
    groupedMap.get(key).push(e);
  }
  const groupedRows = Array.from(groupedMap.entries())
    .map(([key, slice]) => ({
      key,
      label: groupBy === 'session' ? key.slice(0, 12) : key,
      fullKey: key,
      ...summarizeLedgerSlice(slice, options, nowDate)
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens);

  return {
    bounds,
    provenance: provenanceFilter,
    summary,
    prevSummary,
    comparison,
    unattributable: {
      ...unattributableSummary,
      sessions: unattributableEntries.map(e => ({
        convoId: e.convoId,
        model: e.model || 'unknown',
        project: e.project || '未知项目',
        spanStartDay: e.spanStartDay,
        spanEndDay: e.spanEndDay,
        totalTokens: (nonNegInt(e.inputTokens) ?? 0) + (nonNegInt(e.cachedInputTokens) ?? 0) + (nonNegInt(e.outputTokens) ?? 0)
      }))
    },
    dailySeries,
    groupBy,
    groupedRows,
    availableFilters: {
      models: availableModels,
      projects: availableProjects,
      sessions: availableSessions
    }
  };
}

/**
 * 功能 2A：日期 × 小时消耗热力图
 * 区分 'has_usage' / 'observed_zero' / 'no_data'
 */
function buildUsageHeatmap(ledgerEntries = [], observations = [], options = {}) {
  const nowMs = options.nowMs ?? Date.now();
  const nowDate = new Date(nowMs);
  const provenanceFilter = options.provenance || 'real';
  const metric = options.metric === 'cost' ? 'cost' : 'tokens';
  const bounds = getTaipeiPeriodBounds(options.rangeType || '7d', nowMs, {
    startDate: options.startDate,
    endDate: options.endDate
  });

  const dayKeys = bounds.startMs != null && bounds.endMs != null
    ? listTaipeiDates(bounds.startMs, bounds.endMs)
    : listTaipeiDates(nowMs - 6 * DAY_MS, nowMs);
  const daySet = new Set(dayKeys);

  const deduped = deduplicateLedgerEntries(ledgerEntries)
    .filter(e => (e.provenance || 'real') === provenanceFilter)
    .filter(e => {
      if (options.model && options.model !== 'all' && e.model !== options.model) return false;
      if (options.project && options.project !== 'all' && e.project !== options.project) return false;
      if (options.sessionId && options.sessionId !== 'all' && e.convoId !== options.sessionId) return false;
      return true;
    });

  // 观测标记 (dayKey|hour)
  const observedCells = new Set();
  for (const obs of observations || []) {
    if (!obs || (obs.provenance || 'real') !== provenanceFilter) continue;
    // Older observation markers proved connectivity only, not zero usage.
    if (obs.usageEvidence !== 'zero_delta') continue;
    if (options.model && options.model !== 'all' && obs.model && obs.model !== options.model) continue;
    if (options.project && options.project !== 'all' && obs.project && obs.project !== options.project) continue;
    if (options.sessionId && options.sessionId !== 'all' && obs.convoId && obs.convoId !== options.sessionId) continue;
    const dk = obs.dayKey;
    const hr = Number.isInteger(obs.hour) ? obs.hour : null;
    if (dk && daySet.has(dk) && hr != null && hr >= 0 && hr <= 23) {
      observedCells.add(`${dk}|${hr}`);
    }
  }

  // 初始化二维矩阵
  const cellMap = new Map();
  for (const dk of dayKeys) {
    for (let h = 0; h < 24; h++) {
      cellMap.set(`${dk}|${h}`, {
        dateKey: dk,
        hour: h,
        status: observedCells.has(`${dk}|${h}`) ? 'observed_zero' : 'no_data',
        inputTokens: null,
        cachedInputTokens: null,
        outputTokens: null,
        reasoningTokens: null,
        totalTokens: 0,
        costCompleteUsd: null,
        costSubtotalUsd: null,
        hasUnpricedTokens: false,
        hasMissingFields: false,
        requests: 0,
        breakdownMap: new Map()
      });
    }
  }

  const unplacedEntries = [];
  for (const e of deduped) {
    const ts = parseTimestampMs(e.occurredAt);
    const dk = e.dayKey || toTaipeiDateKey(ts);
    const hr = Number.isInteger(e.hour) ? e.hour : (e.attribution === 'incremental' || e.attribution === 'exact_hour' ? toTaipeiHour(ts) : null);

    if (e.attribution === 'cross_day_unsplit') {
      const sDay = e.spanStartDay || dk;
      const eDay = e.spanEndDay || dk;
      if (sDay && eDay && dayKeys.length > 0 && eDay >= dayKeys[0] && sDay <= dayKeys[dayKeys.length - 1]) {
        unplacedEntries.push(e);
      }
      continue;
    }

    if (!dk || !daySet.has(dk)) continue;
    if (hr == null || hr < 0 || hr > 23) {
      unplacedEntries.push(e);
      continue;
    }

    const cell = cellMap.get(`${dk}|${hr}`);
    if (!cell) continue;
    const rawInp = nonNegInt(e.inputTokens);
    const rawCac = nonNegInt(e.cachedInputTokens);
    const rawOut = nonNegInt(e.outputTokens);
    const rawReas = nonNegInt(e.reasoningTokens);
    const tot = (rawInp ?? 0) + (rawCac ?? 0) + (rawOut ?? 0);
    if (rawInp != null && rawCac != null && rawOut != null && tot === 0) observedCells.add(`${dk}|${hr}`);

    if (rawInp != null) cell.inputTokens = (cell.inputTokens ?? 0) + rawInp;
    else cell.hasMissingFields = true;
    if (rawCac != null) cell.cachedInputTokens = (cell.cachedInputTokens ?? 0) + rawCac;
    else cell.hasMissingFields = true;
    if (rawOut != null) cell.outputTokens = (cell.outputTokens ?? 0) + rawOut;
    else cell.hasMissingFields = true;
    if (rawReas != null && (rawOut == null || rawReas <= rawOut)) {
      cell.reasoningTokens = (cell.reasoningTokens ?? 0) + rawReas;
    }
    cell.totalTokens += tot;
    if (Number.isInteger(e.turnDelta) && e.turnDelta >= 0) cell.requests += e.turnDelta;
    else if (Number.isInteger(e.turnCount) && e.turnCount >= 0 && e.kind === 'baseline') cell.requests += e.turnCount;

    const cost = computeEntryCost(
      { inputTokens: rawInp, cachedInputTokens: rawCac, outputTokens: rawOut, reasoningTokens: rawReas },
      { ...options, model: e.model },
      nowDate
    );
    if (cost.total !== null) {
      cell.costCompleteUsd = Number(((cell.costCompleteUsd ?? 0) + cost.total).toFixed(6));
    } else if (tot > 0 || rawInp != null || rawCac != null || rawOut != null) {
      cell.hasUnpricedTokens = true;
      if (cost.subtotal !== null) {
        cell.costSubtotalUsd = Number(((cell.costSubtotalUsd ?? 0) + cost.subtotal).toFixed(6));
      }
    }

    const bkKey = `${e.convoId || 'unknown'}|${e.model || 'unknown'}|${e.project || '未知项目'}`;
    if (!cell.breakdownMap.has(bkKey)) {
      cell.breakdownMap.set(bkKey, {
        convoId: e.convoId || 'unknown',
        model: e.model || 'unknown',
        project: e.project || '未知项目',
        inputTokens: null,
        cachedInputTokens: null,
        outputTokens: null,
        totalTokens: 0,
        costCompleteUsd: null,
        costSubtotalUsd: null,
        hasUnpriced: false
      });
    }
    const bk = cell.breakdownMap.get(bkKey);
    if (rawInp != null) bk.inputTokens = (bk.inputTokens ?? 0) + rawInp;
    if (rawCac != null) bk.cachedInputTokens = (bk.cachedInputTokens ?? 0) + rawCac;
    if (rawOut != null) bk.outputTokens = (bk.outputTokens ?? 0) + rawOut;
    bk.totalTokens += tot;
    if (cost.total !== null) {
      bk.costCompleteUsd = Number(((bk.costCompleteUsd ?? 0) + cost.total).toFixed(6));
    } else if (tot > 0 || rawInp != null || rawCac != null || rawOut != null) {
      bk.hasUnpriced = true;
      if (cost.subtotal !== null) {
        bk.costSubtotalUsd = Number(((bk.costSubtotalUsd ?? 0) + cost.subtotal).toFixed(6));
      }
    }
  }

  let maxValue = 0;
  let observedZeroCount = 0;
  let noDataCount = 0;
  let hasUsageCount = 0;

  const rows = dayKeys.map(dk => {
    const cells = [];
    for (let h = 0; h < 24; h++) {
      const raw = cellMap.get(`${dk}|${h}`);
      const status = raw.totalTokens > 0
        ? 'has_usage'
        : !raw.hasMissingFields && observedCells.has(`${dk}|${h}`)
          ? 'observed_zero'
          : 'no_data';
      if (status === 'has_usage') hasUsageCount++;
      else if (status === 'observed_zero') observedZeroCount++;
      else noDataCount++;

      // 仅当单元格内全部条目具备完整计价与 Token 分类时，才报告完整 costUsd；否则 costUsd=null 并保留已知小计 costSubtotalUsd
      const cellCostUsd = !raw.hasUnpricedTokens ? raw.costCompleteUsd : null;
      const cellSubtotalUsd = (raw.costCompleteUsd != null || raw.costSubtotalUsd != null)
        ? Number(((raw.costCompleteUsd ?? 0) + (raw.costSubtotalUsd ?? 0)).toFixed(6))
        : null;

      const val = metric === 'cost' ? cellCostUsd : raw.totalTokens;
      if (val != null && val > maxValue) maxValue = val;

      const breakdown = Array.from(raw.breakdownMap.values())
        .map(b => ({
          convoId: b.convoId,
          model: b.model,
          project: b.project,
          inputTokens: b.inputTokens,
          cachedInputTokens: b.cachedInputTokens,
          outputTokens: b.outputTokens,
          totalTokens: b.totalTokens,
          costUsd: !b.hasUnpriced ? b.costCompleteUsd : null,
          costSubtotalUsd: (b.costCompleteUsd != null || b.costSubtotalUsd != null)
            ? Number(((b.costCompleteUsd ?? 0) + (b.costSubtotalUsd ?? 0)).toFixed(6))
            : null,
          hasUnpriced: b.hasUnpriced
        }))
        .sort((a, b) => b.totalTokens - a.totalTokens);

      cells.push({
        dateKey: dk,
        hour: h,
        status,
        inputTokens: raw.inputTokens,
        cachedInputTokens: raw.cachedInputTokens,
        outputTokens: raw.outputTokens,
        reasoningTokens: raw.reasoningTokens,
        totalTokens: raw.totalTokens,
        costUsd: cellCostUsd,
        costSubtotalUsd: cellSubtotalUsd,
        hasUnpricedTokens: raw.hasUnpricedTokens,
        hasMissingFields: raw.hasMissingFields,
        requests: raw.requests,
        value: val,
        breakdown
      });
    }
    return { dateKey: dk, cells };
  });

  const unplacedSummary = summarizeLedgerSlice(unplacedEntries, options, nowDate);

  return {
    bounds,
    metric,
    unit: metric === 'cost' ? 'USD' : 'Token',
    days: dayKeys,
    rows,
    maxValue,
    stats: { hasUsageCount, observedZeroCount, noDataCount },
    unplaced: {
      entryCount: unplacedEntries.length,
      totalTokens: unplacedSummary.totalTokens,
      sessions: unplacedSummary.reliableSessions
    }
  };
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid];
}

/**
 * 功能 2B：异常消耗检测（纯函数 + 冷却/去重管理器）
 */
const DEFAULT_ANOMALY_CONFIG = {
  minBaselineSamples: 5,
  spikeMultiplier: 3,
  minSpikeTokens: 50000,
  sustainedHoursCount: 3,
  sustainedMultiplier: 2,
  minSustainedTokensPerHour: 30000,
  minCacheBaselineSamples: 3,
  minCacheInputTokens: 20000,
  minBaselineCacheRate: 50,
  cacheDropPoints: 30,
  cooldownMs: 30 * 60 * 1000
};

function buildHourlyBucketsFromLedger(ledgerEntries = [], provenanceFilter = 'real') {
  const deduped = deduplicateLedgerEntries(ledgerEntries)
    .filter(e => (e.provenance || 'real') === provenanceFilter)
    .filter(e => Number.isInteger(e.hour) && e.hour >= 0 && e.hour <= 23 && e.attribution !== 'cross_day_unsplit' && e.attribution !== 'same_day_multi_hour');

  const buckets = new Map();
  for (const e of deduped) {
    const ts = parseTimestampMs(e.occurredAt);
    const dk = e.dayKey || toTaipeiDateKey(ts);
    const hr = Number.isInteger(e.hour) ? e.hour : toTaipeiHour(ts);
    if (!dk || hr == null) continue;
    const key = `${dk} ${pad2(hr)}`;
    if (!buckets.has(key)) {
      buckets.set(key, {
        bucketKey: key,
        dayKey: dk,
        hour: hr,
        sortMs: taipeiDayStartMs(dk) + hr * 3600 * 1000,
        inputTokens: 0,
        cachedInputTokens: 0,
        cacheKnownInput: 0,
        cacheKnownCached: 0,
        outputTokens: 0,
        totalTokens: 0,
        models: new Set(),
        projects: new Set(),
        convoIds: new Set()
      });
    }
    const b = buckets.get(key);
    const rawInp = nonNegInt(e.inputTokens);
    const rawCac = nonNegInt(e.cachedInputTokens);
    const rawOut = nonNegInt(e.outputTokens);
    b.inputTokens += rawInp ?? 0;
    b.cachedInputTokens += rawCac ?? 0;
    b.outputTokens += rawOut ?? 0;
    b.totalTokens += (rawInp ?? 0) + (rawCac ?? 0) + (rawOut ?? 0);
    if (rawInp != null && rawCac != null) {
      b.cacheKnownInput += rawInp;
      b.cacheKnownCached += rawCac;
    }
    if (e.model) b.models.add(e.model);
    if (e.project) b.projects.add(e.project);
    if (e.convoId) b.convoIds.add(e.convoId);
  }

  return Array.from(buckets.values())
    .sort((a, b) => a.sortMs - b.sortMs)
    .map(b => {
      const totalInput = b.cacheKnownInput + b.cacheKnownCached;
      return {
        ...b,
        totalInput,
        cacheRate: totalInput > 0 ? Number(((b.cacheKnownCached / totalInput) * 100).toFixed(1)) : null,
        models: Array.from(b.models),
        projects: Array.from(b.projects),
        convoIds: Array.from(b.convoIds)
      };
    });
}

function detectUsageAnomalies(hourlyBuckets = [], activeSession = null, options = {}) {
  const cfg = { ...DEFAULT_ANOMALY_CONFIG, ...(options.config || {}) };
  const provenance = options.provenance || 'real';
  const nowMs = options.nowMs ?? Date.now();
  const candidates = [];

  // 只看有正消耗的有效小时桶做基线
  const activeHours = hourlyBuckets.filter(b => b.totalTokens > 0);
  if (activeHours.length >= cfg.minBaselineSamples + 1) {
    const latest = activeHours[activeHours.length - 1];
    const baselineSlice = activeHours.slice(0, -1).slice(-24);
    const baseMedian = median(baselineSlice.map(b => b.totalTokens));
    const spikeThreshold = Math.max(cfg.minSpikeTokens, Math.round(baseMedian * cfg.spikeMultiplier));

    if (latest.totalTokens >= spikeThreshold) {
      candidates.push({
        ruleType: 'spike_rate',
        severity: latest.totalTokens >= spikeThreshold * 1.5 ? 'critical' : 'warning',
        occurredAt: new Date(latest.sortMs || nowMs).toISOString(),
        taipeiTime: `${latest.bucketKey}:00 (Asia/Taipei)`,
        bucketKey: latest.bucketKey,
        observedValue: latest.totalTokens,
        observedLabel: `${latest.totalTokens.toLocaleString()} Token/小时`,
        baselineValue: Math.round(baseMedian),
        thresholdValue: spikeThreshold,
        baselineLabel: `近期小时中位基线 ${Math.round(baseMedian).toLocaleString()} Token（阈值 ${spikeThreshold.toLocaleString()}）`,
        reason: `单小时消耗达到近期中位基线的 ${(latest.totalTokens / Math.max(1, baseMedian)).toFixed(1)} 倍（样本 ${baselineSlice.length} 个活跃小时）`,
        scope: {
          convoId: latest.convoIds?.[0] || null,
          model: latest.models?.[0] || null,
          project: latest.projects?.[0] || null
        },
        provenance,
        dedupeKey: `spike_rate|${latest.bucketKey}`
      });
    }

    // 规则 2：连续高消耗（需要连续小时均有观测且连续超过持续高消耗阈值）
    const sustainedHours = cfg.sustainedHoursCount;
    if (activeHours.length >= cfg.minBaselineSamples + sustainedHours) {
      const tail = activeHours.slice(-sustainedHours);
      const isConsecutiveHours = tail.every((b, idx) => idx === 0 || b.sortMs - tail[idx - 1].sortMs === 3600 * 1000);
      const preBaseline = activeHours.slice(0, -sustainedHours).slice(-24);
      const preMedian = median(preBaseline.map(b => b.totalTokens));
      const sustainedThreshold = Math.max(cfg.minSustainedTokensPerHour, Math.round(preMedian * cfg.sustainedMultiplier));

      if (isConsecutiveHours && preBaseline.length >= cfg.minBaselineSamples && tail.every(b => b.totalTokens >= sustainedThreshold)) {
        const tailSum = tail.reduce((s, b) => s + b.totalTokens, 0);
        const latestBucket = tail[tail.length - 1];
        candidates.push({
          ruleType: 'sustained_high',
          severity: 'warning',
          occurredAt: new Date(latestBucket.sortMs || nowMs).toISOString(),
          taipeiTime: `${tail[0].bucketKey}:00 ~ ${latestBucket.bucketKey}:59 (Asia/Taipei)`,
          bucketKey: `${tail[0].bucketKey}..${latestBucket.bucketKey}`,
          observedValue: tailSum,
          observedLabel: `连续 ${sustainedHours} 小时合计 ${tailSum.toLocaleString()} Token`,
          baselineValue: Math.round(preMedian),
          thresholdValue: sustainedThreshold,
          baselineLabel: `基线 ${Math.round(preMedian).toLocaleString()} Token/h · 连续阈值 ≥ ${sustainedThreshold.toLocaleString()} Token/h`,
          reason: `连续 ${sustainedHours} 个观测小时均高于持续高消耗阈值`,
          scope: {
            convoId: latestBucket.convoIds?.[0] || null,
            model: latestBucket.models?.[0] || null,
            project: latestBucket.projects?.[0] || null
          },
          provenance,
          dedupeKey: `sustained_high|${latestBucket.bucketKey}`
        });
      }
    }
  }

  // 规则 3：缓存命中率明显下降
  const cacheEligibleHours = hourlyBuckets.filter(b => b.totalInput >= cfg.minCacheInputTokens && b.cacheRate != null);
  const currentCacheTarget = activeSession && activeSession.totalInput >= cfg.minCacheInputTokens && activeSession.cacheRate != null
    ? {
        key: activeSession.convoId || activeSession.bucketKey || 'active',
        cacheRate: activeSession.cacheRate,
        totalInput: activeSession.totalInput,
        sortMs: nowMs,
        taipeiTime: formatTaipeiTime(nowMs),
        convoId: activeSession.convoId || null,
        model: activeSession.model || null,
        project: activeSession.project || null
      }
    : cacheEligibleHours.length >= cfg.minCacheBaselineSamples + 1
      ? {
          key: cacheEligibleHours[cacheEligibleHours.length - 1].bucketKey,
          cacheRate: cacheEligibleHours[cacheEligibleHours.length - 1].cacheRate,
          totalInput: cacheEligibleHours[cacheEligibleHours.length - 1].totalInput,
          sortMs: cacheEligibleHours[cacheEligibleHours.length - 1].sortMs,
          taipeiTime: `${cacheEligibleHours[cacheEligibleHours.length - 1].bucketKey}:00 (Asia/Taipei)`,
          convoId: cacheEligibleHours[cacheEligibleHours.length - 1].convoIds?.[0] || null,
          model: cacheEligibleHours[cacheEligibleHours.length - 1].models?.[0] || null,
          project: cacheEligibleHours[cacheEligibleHours.length - 1].projects?.[0] || null,
          excludeLastHour: true
        }
      : null;

  if (currentCacheTarget) {
    const basePool = currentCacheTarget.excludeLastHour
      ? cacheEligibleHours.slice(0, -1).slice(-24)
      : cacheEligibleHours.slice(-24);
    if (basePool.length >= cfg.minCacheBaselineSamples) {
      const baselineCacheMedian = median(basePool.map(b => b.cacheRate));
      const thresholdCache = Number((baselineCacheMedian - cfg.cacheDropPoints).toFixed(1));
      if (baselineCacheMedian >= cfg.minBaselineCacheRate && currentCacheTarget.cacheRate <= thresholdCache) {
        candidates.push({
          ruleType: 'cache_drop',
          severity: currentCacheTarget.cacheRate <= 15 ? 'critical' : 'warning',
          occurredAt: new Date(currentCacheTarget.sortMs || nowMs).toISOString(),
          taipeiTime: currentCacheTarget.taipeiTime,
          bucketKey: currentCacheTarget.key,
          observedValue: currentCacheTarget.cacheRate,
          observedLabel: `缓存命中率 ${currentCacheTarget.cacheRate}%（输入 ${currentCacheTarget.totalInput.toLocaleString()}）`,
          baselineValue: Number(baselineCacheMedian.toFixed(1)),
          thresholdValue: thresholdCache,
          baselineLabel: `近期基线 ${baselineCacheMedian.toFixed(1)}%（降幅阈值 ≤ ${thresholdCache}%）`,
          reason: `缓存命中率较近期中位基线下降 ${(baselineCacheMedian - currentCacheTarget.cacheRate).toFixed(1)} 个百分点`,
          scope: {
            convoId: currentCacheTarget.convoId,
            model: currentCacheTarget.model,
            project: currentCacheTarget.project
          },
          provenance,
          dedupeKey: `cache_drop|${currentCacheTarget.key}`
        });
      }
    }
  }

  return candidates;
}

class AnomalyTracker {
  constructor(options = {}) {
    this.cooldownMs = options.cooldownMs ?? DEFAULT_ANOMALY_CONFIG.cooldownMs;
    this.notifyMaxAgeMs = options.notifyMaxAgeMs ?? 2 * 3600 * 1000;
    this.maxSeen = options.maxSeen ?? 500;
    this.now = options.now || (() => Date.now());
    this.seenKeys = new Map();
    this.lastRuleAt = new Map();
  }

  hydrateSeen(dedupeKeys = []) {
    const nowMs = this.now();
    for (const key of dedupeKeys) {
      if (typeof key !== 'string' || !key || this.seenKeys.has(key)) continue;
      if (this.seenKeys.size >= this.maxSeen) {
        const oldest = this.seenKeys.keys().next().value;
        if (oldest) this.seenKeys.delete(oldest);
      }
      this.seenKeys.set(key, nowMs);
    }
  }

  evaluate(hourlyBuckets, activeSession, options = {}) {
    const nowMs = this.now();
    const provenance = options.provenance || 'real';
    const isInitialBackfill = options.isInitialBackfill === true;
    const raw = detectUsageAnomalies(hourlyBuckets, activeSession, { ...options, nowMs, provenance });
    const accepted = [];
    for (const item of raw) {
      if (this.seenKeys.has(item.dedupeKey)) continue;

      const occurredMs = parseTimestampMs(item.occurredAt);
      const ageMs = occurredMs != null ? (nowMs - occurredMs) : Infinity;
      const isFresh = Number.isFinite(ageMs) && ageMs <= this.notifyMaxAgeMs && ageMs >= -60000;
      const shouldNotifySystem = provenance === 'real' && !isInitialBackfill && isFresh;

      if (shouldNotifySystem) {
        const lastAt = this.lastRuleAt.get(item.ruleType);
        if (lastAt != null && nowMs - lastAt < this.cooldownMs) continue;
        this.lastRuleAt.set(item.ruleType, nowMs);
      }

      if (this.seenKeys.size >= this.maxSeen) {
        const oldest = this.seenKeys.keys().next().value;
        if (oldest) this.seenKeys.delete(oldest);
      }
      this.seenKeys.set(item.dedupeKey, nowMs);

      accepted.push({
        id: `anom_${item.ruleType}_${nowMs}_${Math.random().toString(36).slice(2, 7)}`,
        ...item,
        isHistorical: !isFresh || isInitialBackfill,
        shouldNotifySystem
      });
    }
    return accepted;
  }

  reset() {
    this.seenKeys.clear();
    this.lastRuleAt.clear();
  }
}

/**
 * 功能 3：上下文容量监控纯函数
 * 禁止用会话累计 Token 直接计算当前上下文占用
 */
function resolveModelContextLimit(model, hostLimit = null, limitsCatalog = modelLimitsConfig) {
  if (typeof hostLimit === 'number' && Number.isFinite(hostLimit) && hostLimit > 0) {
    return {
      limit: Math.round(hostLimit),
      maxOutput: null,
      unifiedBudget: null,
      source: 'host_metadata',
      sourceLabel: '宿主元数据',
      checkedAt: null,
      referenceUrl: null,
      note: '来自当前连接宿主提供的模型上下文上限。'
    };
  }
  const normalized = normalizeModelName(model);
  if (normalized && normalized !== 'unknown') {
    const models = Array.isArray(limitsCatalog?.models) ? limitsCatalog.models : [];
    for (const entry of models) {
      const aliases = (entry.aliases || []).map(a => normalizeModelName(a));
      if (aliases.includes(normalized)) {
        return {
          limit: entry.contextLimit,
          maxOutput: entry.maxOutput ?? null,
          unifiedBudget: entry.unifiedBudget ?? null,
          source: 'official_reference',
          sourceLabel: '官方公开规格快照',
          checkedAt: limitsCatalog.checkedAt || null,
          referenceUrl: entry.source || null,
          note: entry.note || null
        };
      }
    }
  }
  return {
    limit: null,
    maxOutput: null,
    unifiedBudget: null,
    source: 'unknown',
    sourceLabel: '未知上限（不猜测）',
    checkedAt: limitsCatalog?.checkedAt || null,
    referenceUrl: null,
    note: model ? `未知模型「${model}」的官方上下文上限，不做猜测。` : '尚未识别当前模型。'
  };
}

function computeContextCapacity(params = {}) {
  const model = params.model || null;
  const limitInfo = resolveModelContextLimit(model, params.hostLimit ?? null, params.limitsCatalog || modelLimitsConfig);
  const reqInput = nonNegInt(params.requestInputTokens);
  const reqCached = nonNegInt(params.requestCachedTokens);
  const reqOutput = nonNegInt(params.requestOutputTokens);
  const sessionTotal = nonNegInt(params.sessionTotalTokens);
  const sessionOutput = nonNegInt(params.sessionOutputTokens);
  const sessionCached = nonNegInt(params.sessionCachedTokens);

  const measurementKind = params.measurementKind || (reqInput != null ? 'measured' : 'unavailable');
  // 严格只用当前请求输入（非缓存 + 缓存读取），绝不用 sessionTotal
  const currentContextTokens = measurementKind === 'unavailable' || reqInput == null
    ? null
    : reqInput + (reqCached ?? 0);

  const limit = limitInfo.limit;
  const usedPercent = currentContextTokens != null && limit != null && limit > 0
    ? Number(((currentContextTokens / limit) * 100).toFixed(1))
    : null;
  const remainingTokens = currentContextTokens != null && limit != null
    ? Math.max(0, limit - currentContextTokens)
    : null;
  const overLimit = currentContextTokens != null && limit != null && currentContextTokens > limit;

  let warningLevel = 'unknown';
  let warningMessage = null;
  if (usedPercent != null) {
    if (usedPercent >= 90) {
      warningLevel = 'critical';
      warningMessage = `当前请求上下文已达上限 ${usedPercent}%，接近或超出窗口限制，建议新建会话或压缩上下文。`;
    } else if (usedPercent >= 75) {
      warningLevel = 'elevated';
      warningMessage = `当前请求上下文已使用 ${usedPercent}%，剩余 ${remainingTokens?.toLocaleString()} Token。`;
    } else {
      warningLevel = 'normal';
    }
  }

  return {
    model,
    limitInfo,
    measurementKind,
    source: params.source || null,
    updatedAt: params.updatedAt || null,
    unavailableReason: currentContextTokens == null
      ? (params.unavailableReason || '宿主未提供当前请求单步输入 Token，不能使用会话累计值替代。')
      : null,
    currentRequest: {
      contextTokens: currentContextTokens,
      inputTokens: reqInput,
      cachedTokens: reqCached,
      outputTokens: reqOutput
    },
    sessionTotals: {
      totalTokens: sessionTotal,
      outputTokens: sessionOutput,
      cachedTokens: sessionCached
    },
    usedPercent,
    remainingTokens,
    overLimit,
    warningLevel,
    warningMessage
  };
}

/**
 * 功能 4：模型实际表现对比
 */
function percentile(values, p) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) return sorted[0];
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  const frac = idx - lo;
  return sorted[lo] + (sorted[hi] - sorted[lo]) * frac;
}

function summarizeNumericStats(values, digits = 1) {
  if (!values.length) {
    return { validCount: 0, mean: null, p50: null, p95: null };
  }
  const sum = values.reduce((a, b) => a + b, 0);
  const round = v => Number(v.toFixed(digits));
  return {
    validCount: values.length,
    mean: round(sum / values.length),
    p50: round(percentile(values, 0.5)),
    p95: round(percentile(values, 0.95))
  };
}

function isReliableTerminalRecord(record) {
  if (!record || typeof record !== 'object') return false;
  if (record.terminalEvidence === 'step_only' || record.terminalEvidence === 'unverified') return false;
  if (record.status === 'completed') return record.isComplete === true;
  if (record.status === 'failed' || record.status === 'error' || record.status === 'cancelled') return true;
  return false;
}

function compareModelPerformance(records = [], options = {}) {
  const nowMs = options.nowMs ?? Date.now();
  const nowDate = new Date(nowMs);
  const rangeType = options.rangeType || 'all';
  const bounds = getTaipeiPeriodBounds(rangeType, nowMs, {
    startDate: options.startDate,
    endDate: options.endDate
  });

  let excludedFixtureCount = 0;
  const realRecords = [];
  for (const r of records || []) {
    if (!r || typeof r !== 'object') continue;
    if ((r.provenance || 'real') !== 'real') {
      excludedFixtureCount++;
      continue;
    }
    realRecords.push(r);
  }

  const availableProjects = Array.from(new Set(realRecords.map(r => r.project).filter(Boolean))).sort();
  const availableCategories = Array.from(new Set(realRecords.map(r => r.taskCategory).filter(Boolean))).sort();

  const filtered = realRecords.filter(r => {
    if (bounds.startDay && bounds.endDay) {
      const ts = parseTimestampMs(r.occurredAt);
      const dk = toTaipeiDateKey(ts);
      if (!dk || dk < bounds.startDay || dk > bounds.endDay) return false;
    }
    if (options.project && options.project !== 'all' && r.project !== options.project) return false;
    if (options.taskCategory && options.taskCategory !== 'all' && (r.taskCategory || 'uncategorized') !== options.taskCategory) return false;
    return true;
  });

  const byModel = new Map();
  for (const r of filtered) {
    const modelName = r.model || 'unknown';
    if (!byModel.has(modelName)) byModel.set(modelName, []);
    byModel.get(modelName).push(r);
  }

  const models = Array.from(byModel.entries()).map(([model, rows]) => {
    const durations = [];
    const latencies = [];
    const speeds = [];
    const categories = new Set();

    let totalInput = 0;
    let totalCached = 0;
    let totalOutput = 0;
    let totalReasoning = 0;
    let validInputCount = 0;
    let validCachedCount = 0;
    let validOutputCount = 0;
    let validReasoningCount = 0;

    let costTotalUsd = 0;
    let costOutputTokens = 0;
    let pricedCount = 0;
    let unpricedCount = 0;

    let reliableTerminalCount = 0;
    let successCount = 0;
    let failedCount = 0;
    let cancelledCount = 0;
    let unknownOrIncompleteCount = 0;

    let retryValidCount = 0;
    let totalRetries = 0;
    let retriedSamples = 0;
    let mixedModelCount = 0;
    let durationScopeUnavailableCount = 0;
    let partialUsageCount = 0;

    for (const r of rows) {
      if (r.taskCategory) categories.add(r.taskCategory);
      if (r.mixedModel) mixedModelCount++;
      if (r.durationScopeUnavailable) durationScopeUnavailableCount++;
      if (r.inputTokens == null || r.cachedInputTokens == null || r.outputTokens == null ||
          r.hasMissingInput || r.hasMissingCached || r.hasMissingOutput) partialUsageCount++;

      const dur = nonNegNum(r.durationSeconds);
      if (dur != null) durations.push(dur);

      const lat = nonNegNum(r.latencyMs);
      if (lat != null) latencies.push(lat);

      const spd = nonNegNum(r.averageSpeedToks);
      if (spd != null && spd > 0) speeds.push(spd);

      const inp = nonNegInt(r.inputTokens);
      const cac = nonNegInt(r.cachedInputTokens);
      const out = nonNegInt(r.outputTokens);
      const reas = nonNegInt(r.reasoningTokens);

      if (inp != null) { totalInput += inp; validInputCount++; }
      if (cac != null) { totalCached += cac; validCachedCount++; }
      if (out != null) { totalOutput += out; validOutputCount++; }
      if (reas != null && (out == null || reas <= out)) { totalReasoning += reas; validReasoningCount++; }

      {
        const c = computeEntryCost(
          { inputTokens: inp, cachedInputTokens: cac, outputTokens: out, reasoningTokens: reas },
          { pricingMode: options.pricingMode || 'matched', overridePrices: options.overridePrices, model },
          nowDate
        );
        if (c.total !== null) {
          costTotalUsd += c.total;
          costOutputTokens += out;
          pricedCount++;
        } else {
          unpricedCount++;
        }
      }

      if (isReliableTerminalRecord(r)) {
        reliableTerminalCount++;
        if (r.status === 'completed') successCount++;
        else if (r.status === 'failed' || r.status === 'error') failedCount++;
        else if (r.status === 'cancelled') cancelledCount++;
      } else {
        unknownOrIncompleteCount++;
      }

      if (Number.isInteger(r.attempts) && r.attempts >= 1) {
        retryValidCount++;
        const retries = r.attempts - 1;
        totalRetries += retries;
        if (retries > 0) retriedSamples++;
      }
    }

    const durationStats = summarizeNumericStats(durations, 1);
    const latencyStats = summarizeNumericStats(latencies, 0);
    const speedStats = summarizeNumericStats(speeds, 1);

    const knownTotalInput = validInputCount > 0 && validCachedCount > 0 ? totalInput + totalCached : null;
    const cacheRate = knownTotalInput && knownTotalInput > 0
      ? Number(((totalCached / knownTotalInput) * 100).toFixed(1))
      : null;

    const costPer1kOutputUsd = pricedCount > 0 && costOutputTokens > 0
      ? Number((costTotalUsd / (costOutputTokens / 1000)).toFixed(6))
      : null;
    const costPer1mOutputUsd = pricedCount > 0 && costOutputTokens > 0
      ? Number((costTotalUsd / (costOutputTokens / 1e6)).toFixed(4))
      : null;

    const successRate = reliableTerminalCount > 0
      ? Number(((successCount / reliableTerminalCount) * 100).toFixed(1))
      : null;
    const failureRate = reliableTerminalCount > 0
      ? Number(((failedCount / reliableTerminalCount) * 100).toFixed(1))
      : null;
    const retryRate = retryValidCount > 0
      ? Number(((retriedSamples / retryValidCount) * 100).toFixed(1))
      : null;

    const warnings = [];
    if (rows.length < 5) warnings.push('样本少于 5 条，统计波动可能较大');
    if (mixedModelCount > 0) warnings.push(`${mixedModelCount} 条记录来自跨模型切换会话，耗时与速度不按单模型拆算`);
    if (durationScopeUnavailableCount > 0) warnings.push(`${durationScopeUnavailableCount} 条记录缺少与筛选用量一致的分段耗时，耗时与速度保持未知`);
    if (partialUsageCount > 0) warnings.push(`${partialUsageCount} 条记录存在 Token 分类缺口，完整用量与费用未知`);
    if (validOutputCount < rows.length) warnings.push(`${rows.length - validOutputCount} 条记录缺失 Token 用量（未计作 0）`);
    if (reliableTerminalCount === 0) warnings.push('缺少可靠终态证据，成功/失败率保持未知');
    else if (unknownOrIncompleteCount > 0) warnings.push(`${unknownOrIncompleteCount} 条无可靠终态（含单步结束）未计入完成率`);
    if (categories.size > 1) warnings.push(`混合了 ${categories.size} 类任务，直接横向比较需谨慎`);
    if (durationStats.p50 != null && durationStats.p50 > 0 && durationStats.p95 != null && durationStats.p95 / durationStats.p50 >= 5) {
      warnings.push('耗时跨度大（P95 ≥ 5× P50），任务复杂度差异明显');
    }
    if (unpricedCount > 0) warnings.push(`${unpricedCount} 条记录缺少完整 Token 用量或有效单价，费用与单位产出成本未知`);

    return {
      model,
      sampleCount: rows.length,
      duration: { ...durationStats, missingCount: rows.length - durationStats.validCount },
      latency: { ...latencyStats, missingCount: rows.length - latencyStats.validCount },
      speed: {
        ...speedStats,
        missingCount: rows.length - speedStats.validCount,
        note: '基于区间或会话总时长计算的平均输出速率，非模型纯流式生成速度'
      },
      tokens: {
        validInputCount,
        validCachedCount,
        validOutputCount,
        validReasoningCount,
        totalInput: validInputCount > 0 ? totalInput : null,
        totalCached: validCachedCount > 0 ? totalCached : null,
        totalOutput: validOutputCount > 0 ? totalOutput : null,
        totalReasoning: validReasoningCount > 0 ? totalReasoning : null,
        cacheRate
      },
      cost: {
        totalCostUsd: pricedCount > 0 && unpricedCount === 0 ? Number(costTotalUsd.toFixed(6)) : null,
        costPer1kOutputUsd: unpricedCount === 0 ? costPer1kOutputUsd : null,
        costPer1mOutputUsd: unpricedCount === 0 ? costPer1mOutputUsd : null,
        pricedCount,
        unpricedCount,
        isActualHistoryCost: true
      },
      outcomes: {
        reliableTerminalCount,
        successCount,
        failedCount,
        cancelledCount,
        unknownOrIncompleteCount,
        successRate,
        failureRate,
        retryValidCount,
        totalRetries,
        retryRate
      },
      categories: Array.from(categories),
      warnings
    };
  });

  // 默认按样本数降序，不编造“综合胜出排名”
  const sortBy = options.sortBy || 'sampleCount';
  models.sort((a, b) => {
    if (sortBy === 'durationMean') {
      if (a.duration.mean == null && b.duration.mean == null) return b.sampleCount - a.sampleCount;
      if (a.duration.mean == null) return 1;
      if (b.duration.mean == null) return -1;
      return a.duration.mean - b.duration.mean;
    }
    if (sortBy === 'costPer1mOutput') {
      if (a.cost.costPer1mOutputUsd == null && b.cost.costPer1mOutputUsd == null) return b.sampleCount - a.sampleCount;
      if (a.cost.costPer1mOutputUsd == null) return 1;
      if (b.cost.costPer1mOutputUsd == null) return -1;
      return a.cost.costPer1mOutputUsd - b.cost.costPer1mOutputUsd;
    }
    if (sortBy === 'speedMean') {
      if (a.speed.mean == null && b.speed.mean == null) return b.sampleCount - a.sampleCount;
      if (a.speed.mean == null) return 1;
      if (b.speed.mean == null) return -1;
      return b.speed.mean - a.speed.mean;
    }
    return b.sampleCount - a.sampleCount;
  });

  return {
    bounds,
    totalRealRecords: filtered.length,
    excludedFixtureCount,
    availableProjects,
    availableCategories,
    models,
    methodologyNote: '仅统计 provenance=real 的历史记录；缺失字段不补零；单步 PLANNER_RESPONSE DONE 不计作整任务成功；平均速度含等待与工具调用时间。'
  };
}

module.exports = {
  TAIPEI_OFFSET_MS,
  DAY_MS,
  parseTimestampMs,
  toTaipeiParts,
  toTaipeiDateKey,
  toTaipeiHour,
  formatTaipeiTime,
  taipeiDayStartMs,
  listTaipeiDates,
  getTaipeiPeriodBounds,
  normalizeModelName,
  resolveModelPricing,
  computeEntryCost,
  deduplicateLedgerEntries,
  aggregateUsageDashboard,
  buildUsageHeatmap,
  buildHourlyBucketsFromLedger,
  detectUsageAnomalies,
  AnomalyTracker,
  DEFAULT_ANOMALY_CONFIG,
  resolveModelContextLimit,
  computeContextCapacity,
  percentile,
  isReliableTerminalRecord,
  compareModelPerformance
};
