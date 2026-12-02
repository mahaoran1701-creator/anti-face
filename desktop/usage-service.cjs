const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const {
  aggregateUsageDashboard,
  buildUsageHeatmap,
  compareModelPerformance,
  deduplicateLedgerEntries,
  getTaipeiPeriodBounds,
  toTaipeiDateKey,
  parseTimestampMs
} = require('../core/usage-analytics.cjs');
const { calculateAverageSpeed } = require('../core/metrics.cjs');

class UsageAnalyticsService {
  constructor(deps = {}) {
    this.historyStorage = deps.historyStorage;
    this.usageLedger = deps.usageLedger;
    this.telemetryManager = deps.telemetryManager;
    this.getNotificationContext = deps.getNotificationContext || (() => ({}));
    this._lastSyncedStatsKey = null;
  }

  async syncHostStatsIfEnabled() {
    if (!this.historyStorage?.enabled || !this.usageLedger?.enabled) return false;
    if (this.telemetryManager?.mode === 'fixture') return false;
    const appDataDir = this.telemetryManager?.appDataDir;
    if (!appDataDir) return false;
    const statsPath = path.join(appDataDir, 'antigravity_stats_cache.json');
    if (!fsSync.existsSync(statsPath)) return false;
    try {
      const stat = await fs.stat(statsPath);
      const key = `${stat.mtimeMs}:${stat.size}`;
      if (key === this._lastSyncedStatsKey) return false;
      const data = JSON.parse(await fs.readFile(statsPath, 'utf8'));
      this._lastSyncedStatsKey = key;
      await this.usageLedger.syncStatsCache(data);
      return true;
    } catch {
      return false;
    }
  }

  _sanitizeOptions(raw = {}) {
    const allowedRanges = new Set(['today', 'week', 'month', '7d', '30d', 'custom', 'all']);
    const allowedGroupBy = new Set(['model', 'project', 'session']);
    const rangeType = allowedRanges.has(raw.rangeType) ? raw.rangeType : 'today';
    const groupBy = allowedGroupBy.has(raw.groupBy) ? raw.groupBy : 'model';
    const metric = raw.metric === 'cost' ? 'cost' : 'tokens';
    const pricingMode = raw.pricingMode === 'override' ? 'override' : 'matched';
    const cleanDate = v => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);
    const cleanNum = v => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
    const overridePrices = raw.overridePrices && typeof raw.overridePrices === 'object'
      ? {
          input: cleanNum(raw.overridePrices.input),
          cached: cleanNum(raw.overridePrices.cached),
          output: cleanNum(raw.overridePrices.output)
        }
      : null;

    return {
      rangeType,
      startDate: cleanDate(raw.startDate),
      endDate: cleanDate(raw.endDate),
      model: typeof raw.model === 'string' && raw.model.length <= 120 ? raw.model : 'all',
      project: typeof raw.project === 'string' && raw.project.length <= 120 ? raw.project : 'all',
      sessionId: typeof raw.sessionId === 'string' && raw.sessionId.length <= 120 ? raw.sessionId : 'all',
      taskCategory: typeof raw.taskCategory === 'string' && raw.taskCategory.length <= 80 ? raw.taskCategory : 'all',
      groupBy,
      metric,
      pricingMode,
      overridePrices,
      overrideLabel: typeof raw.overrideLabel === 'string' ? raw.overrideLabel.slice(0, 80) : null,
      sortBy: typeof raw.sortBy === 'string' ? raw.sortBy : 'sampleCount',
      sampleSource: raw.sampleSource === 'sessions' ? 'sessions' : 'tasks',
      nowMs: typeof raw.nowMs === 'number' && Number.isFinite(raw.nowMs) ? raw.nowMs : Date.now()
    };
  }

  async getDashboard(rawOptions = {}) {
    await this.syncHostStatsIfEnabled();
    const options = this._sanitizeOptions(rawOptions);
    const { ledgerEntries, corruptCount } = await this.usageLedger.loadAll();
    const dashboard = aggregateUsageDashboard(ledgerEntries, { ...options, provenance: 'real' });
    return {
      ...dashboard,
      historyEnabled: !!this.historyStorage?.enabled,
      telemetryMode: this.telemetryManager?.mode || 'host',
      corruptCount
    };
  }

  async getHeatmap(rawOptions = {}) {
    await this.syncHostStatsIfEnabled();
    const options = this._sanitizeOptions({ rangeType: '7d', ...rawOptions });
    const { ledgerEntries, observations, corruptCount } = await this.usageLedger.loadAll();
    const heatmap = buildUsageHeatmap(ledgerEntries, observations, { ...options, provenance: 'real' });
    return {
      ...heatmap,
      historyEnabled: !!this.historyStorage?.enabled,
      telemetryMode: this.telemetryManager?.mode || 'host',
      corruptCount
    };
  }

  async getAnomalies() {
    await this.syncHostStatsIfEnabled();
    const anomalies = await this.usageLedger.loadAnomalies();
    const sorted = [...anomalies]
      .sort((a, b) => (parseTimestampMs(b.occurredAt) ?? 0) - (parseTimestampMs(a.occurredAt) ?? 0))
      .slice(0, 100);
    return {
      anomalies: sorted,
      historyEnabled: !!this.historyStorage?.enabled,
      telemetryMode: this.telemetryManager?.mode || 'host',
      notificationStatus: this.getNotificationContext()
    };
  }

  _buildSessionRowsFromLedger(ledgerEntries, options = {}) {
    const deduped = deduplicateLedgerEntries(ledgerEntries)
      .filter(e => e && (e.provenance || 'real') === 'real' && e.convoId);

    const modelsByConvo = new Map();
    for (const e of deduped) {
      const m = e.model || 'unknown';
      if (!modelsByConvo.has(e.convoId)) modelsByConvo.set(e.convoId, new Set());
      modelsByConvo.get(e.convoId).add(m);
    }

    const bounds = getTaipeiPeriodBounds(options.rangeType || 'all', options.nowMs ?? Date.now(), {
      startDate: options.startDate,
      endDate: options.endDate
    });

    const byConvoModel = new Map();
    for (const e of deduped) {
      if (bounds.startDay && bounds.endDay) {
        if (e.attribution === 'cross_day_unsplit') continue;
        const dk = e.dayKey || toTaipeiDateKey(parseTimestampMs(e.occurredAt));
        if (!dk || dk < bounds.startDay || dk > bounds.endDay) continue;
      }

      const model = e.model || 'unknown';
      const key = `${e.convoId}::${model}`;
      if (!byConvoModel.has(key)) {
        byConvoModel.set(key, {
          id: `sess_${e.convoId}_${model}`,
          convoId: e.convoId,
          model,
          project: e.project || '未知项目',
          taskCategory: e.taskCategory || null,
          occurredAt: e.occurredAt || null,
          durationSeconds: e.durationSec ?? null,
          latencyMs: null,
          inputTokens: null,
          cachedInputTokens: null,
          outputTokens: null,
          reasoningTokens: null,
          hasMissingInput: false,
          hasMissingCached: false,
          hasMissingOutput: false,
          mixedModel: (modelsByConvo.get(e.convoId)?.size || 0) > 1,
          status: 'unknown',
          isComplete: false,
          terminalEvidence: 'unverified',
          attempts: null,
          provenance: 'real'
        });
      }
      const row = byConvoModel.get(key);
      if (e.project && e.project !== '未知项目') row.project = e.project;
      if (e.taskCategory) row.taskCategory = e.taskCategory;
      if (e.occurredAt) row.occurredAt = e.occurredAt;
      if (!row.mixedModel && typeof e.durationSec === 'number' && Number.isFinite(e.durationSec)) {
        row.durationSeconds = e.durationSec;
      }

      if (typeof e.inputTokens === 'number' && Number.isFinite(e.inputTokens)) {
        row.inputTokens = (row.inputTokens ?? 0) + e.inputTokens;
      } else {
        row.hasMissingInput = true;
      }
      if (typeof e.cachedInputTokens === 'number' && Number.isFinite(e.cachedInputTokens)) {
        row.cachedInputTokens = (row.cachedInputTokens ?? 0) + e.cachedInputTokens;
      } else {
        row.hasMissingCached = true;
      }
      if (typeof e.outputTokens === 'number' && Number.isFinite(e.outputTokens)) {
        row.outputTokens = (row.outputTokens ?? 0) + e.outputTokens;
      } else {
        row.hasMissingOutput = true;
      }
      if (typeof e.reasoningTokens === 'number' && Number.isFinite(e.reasoningTokens)) {
        row.reasoningTokens = (row.reasoningTokens ?? 0) + e.reasoningTokens;
      }
    }

    return Array.from(byConvoModel.values()).map(row => {
      if (row.mixedModel || (bounds.startDay && bounds.endDay)) {
        // 混合模型或按子时间段拆分增量时，整段会话总时长无法安全拆算给单一子段
        row.durationSeconds = null;
        row.durationScopeUnavailable = !!(bounds.startDay && bounds.endDay);
      }
      // Preserve known subtotals separately from complete accounting fields.
      row.knownInputTokens = row.inputTokens;
      row.knownCachedInputTokens = row.cachedInputTokens;
      row.knownOutputTokens = row.outputTokens;
      if (row.hasMissingInput) row.inputTokens = null;
      if (row.hasMissingCached) row.cachedInputTokens = null;
      if (row.hasMissingOutput) row.outputTokens = null;
      row.averageSpeedToks = !row.mixedModel && row.outputTokens != null && row.durationSeconds != null && row.durationSeconds > 0
        ? calculateAverageSpeed(row.outputTokens, row.durationSeconds)
        : null;
      return row;
    });
  }

  async getModelComparison(rawOptions = {}) {
    await this.syncHostStatsIfEnabled();
    const options = this._sanitizeOptions({ rangeType: 'all', ...rawOptions });
    let sourceRecords = [];
    if (options.sampleSource === 'sessions') {
      const { ledgerEntries } = await this.usageLedger.loadAll();
      sourceRecords = this._buildSessionRowsFromLedger(ledgerEntries, options);
    } else {
      const matched = await this.historyStorage.collectMatching({});
      sourceRecords = matched.records || [];
    }
    const comparison = compareModelPerformance(sourceRecords, options);
    return {
      ...comparison,
      sampleSource: options.sampleSource,
      historyEnabled: !!this.historyStorage?.enabled,
      telemetryMode: this.telemetryManager?.mode || 'host'
    };
  }
}

module.exports = { UsageAnalyticsService };
