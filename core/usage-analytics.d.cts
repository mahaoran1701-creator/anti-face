export interface TaipeiPeriodBounds {
  rangeType: string;
  timezone: 'Asia/Taipei';
  weekStartsOn: 'monday';
  startMs: number | null;
  endMs: number | null;
  startDay: string | null;
  endDay: string | null;
  prevStartMs: number | null;
  prevEndMs: number | null;
  prevStartDay: string | null;
  prevEndDay: string | null;
  label: string;
  prevLabel: string | null;
}

export interface UsageLedgerEntry {
  usageEvidence?: 'zero_delta';
  kind: 'baseline' | 'increment' | 'rebase' | 'observation';
  convoId?: string;
  occurredAt: string | null;
  dayKey?: string | null;
  hour?: number | null;
  spanStartDay?: string | null;
  spanEndDay?: string | null;
  attribution: 'exact_hour' | 'incremental' | 'same_day' | 'same_day_multi_hour' | 'cross_day_unsplit';
  model?: string | null;
  project?: string | null;
  inputTokens?: number | null;
  cachedInputTokens?: number | null;
  outputTokens?: number | null;
  reasoningTokens?: number | null;
  totalTokens?: number | null;
  turnDelta?: number | null;
  turnCount?: number | null;
  durationSec?: number | null;
  taskCategory?: string | null;
  provenance?: 'real' | 'fixture';
  dedupeKey?: string;
}

export interface DashboardSummary {
  entryCount: number;
  inputTokens: number;
  cachedInputTokens: number;
  totalInput: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  cacheRate: number | null;
  costUsd: number | null;
  costPartial: boolean;
  costPricedEntries: number;
  costUnpricedEntries: number;
  reliableSessions: number;
  reliableRequests: number | null;
  requestMissingEntries: number;
  knownTokenEntries: number;
  missingTokenEntries: number;
  invalidReasoningCount: number;
}

export interface UsageDashboardResult {
  bounds: TaipeiPeriodBounds;
  provenance: string;
  summary: DashboardSummary;
  prevSummary: DashboardSummary | null;
  comparison: {
    status: 'ok' | 'not_applicable' | 'insufficient_previous' | 'insufficient_current';
    note: string;
    deltaTokens: number | null;
    deltaTokensPercent: number | null;
    deltaCostUsd: number | null;
    deltaCostPercent: number | null;
    deltaCacheRatePoints: number | null;
    deltaSessions: number | null;
  };
  unattributable: DashboardSummary & {
    sessions: Array<{
      convoId?: string;
      model: string;
      project: string;
      spanStartDay?: string | null;
      spanEndDay?: string | null;
      totalTokens: number;
    }>;
  };
  dailySeries: Array<DashboardSummary & { dateKey: string; hasData: boolean }>;
  groupBy: 'model' | 'project' | 'session';
  groupedRows: Array<DashboardSummary & { key: string; label: string; fullKey: string }>;
  availableFilters: {
    models: string[];
    projects: string[];
    sessions: string[];
  };
}

export interface HeatmapCell {
  dateKey: string;
  hour: number;
  status: 'has_usage' | 'observed_zero' | 'no_data';
  inputTokens: number | null;
  cachedInputTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  totalTokens: number;
  costUsd: number | null;
  costSubtotalUsd?: number | null;
  hasUnpricedTokens: boolean;
  hasMissingFields?: boolean;
  requests: number;
  value: number | null;
  breakdown: Array<{
    convoId: string;
    model: string;
    project: string;
    inputTokens: number | null;
    cachedInputTokens: number | null;
    outputTokens: number | null;
    totalTokens: number;
    costUsd: number | null;
    costSubtotalUsd?: number | null;
    hasUnpriced: boolean;
  }>;
}

export interface UsageHeatmapResult {
  bounds: TaipeiPeriodBounds;
  metric: 'tokens' | 'cost';
  unit: 'Token' | 'USD';
  days: string[];
  rows: Array<{ dateKey: string; cells: HeatmapCell[] }>;
  maxValue: number;
  stats: { hasUsageCount: number; observedZeroCount: number; noDataCount: number };
  unplaced: { entryCount: number; totalTokens: number; sessions: number };
}

export interface UsageAnomaly {
  id?: string;
  ruleType: 'spike_rate' | 'sustained_high' | 'cache_drop';
  severity: 'warning' | 'critical';
  occurredAt: string;
  taipeiTime: string;
  bucketKey: string;
  observedValue: number;
  observedLabel: string;
  baselineValue: number;
  thresholdValue: number;
  baselineLabel: string;
  reason: string;
  scope: { convoId: string | null; model: string | null; project: string | null };
  provenance: string;
  dedupeKey: string;
  isHistorical?: boolean;
  shouldNotifySystem?: boolean;
}

export interface ContextCapacitySnapshot {
  model: string | null;
  limitInfo: {
    limit: number | null;
    maxOutput: number | null;
    unifiedBudget: boolean | null;
    source: 'host_metadata' | 'official_reference' | 'unknown';
    sourceLabel: string;
    checkedAt: string | null;
    referenceUrl: string | null;
    note: string | null;
  };
  measurementKind: 'measured' | 'estimated' | 'fixture' | 'unavailable';
  source: string | null;
  updatedAt: string | null;
  unavailableReason: string | null;
  currentRequest: {
    contextTokens: number | null;
    inputTokens: number | null;
    cachedTokens: number | null;
    outputTokens: number | null;
  };
  sessionTotals: {
    totalTokens: number | null;
    outputTokens: number | null;
    cachedTokens: number | null;
  };
  usedPercent: number | null;
  remainingTokens: number | null;
  overLimit: boolean;
  warningLevel: 'normal' | 'elevated' | 'critical' | 'unknown';
  warningMessage: string | null;
}

export interface ModelPerformanceRow {
  model: string;
  sampleCount: number;
  duration: { validCount: number; missingCount: number; mean: number | null; p50: number | null; p95: number | null };
  latency: { validCount: number; missingCount: number; mean: number | null; p50: number | null; p95: number | null };
  speed: { validCount: number; missingCount: number; mean: number | null; p50: number | null; p95: number | null; note: string };
  tokens: {
    validInputCount: number;
    validCachedCount: number;
    validOutputCount: number;
    validReasoningCount: number;
    totalInput: number | null;
    totalCached: number | null;
    totalOutput: number | null;
    totalReasoning: number | null;
    cacheRate: number | null;
  };
  cost: {
    totalCostUsd: number | null;
    costPer1kOutputUsd: number | null;
    costPer1mOutputUsd: number | null;
    pricedCount: number;
    unpricedCount: number;
    isActualHistoryCost: boolean;
  };
  outcomes: {
    reliableTerminalCount: number;
    successCount: number;
    failedCount: number;
    cancelledCount: number;
    unknownOrIncompleteCount: number;
    successRate: number | null;
    failureRate: number | null;
    retryValidCount: number;
    totalRetries: number;
    retryRate: number | null;
  };
  categories: string[];
  warnings: string[];
}

export interface ModelComparisonResult {
  bounds: TaipeiPeriodBounds;
  totalRealRecords: number;
  excludedFixtureCount: number;
  availableProjects: string[];
  availableCategories: string[];
  models: ModelPerformanceRow[];
  methodologyNote: string;
}

export function getTaipeiPeriodBounds(rangeType?: string, nowMs?: number, customRange?: { startDate?: string; endDate?: string } | null): TaipeiPeriodBounds;
export function aggregateUsageDashboard(ledgerEntries: UsageLedgerEntry[], options?: Record<string, any>): UsageDashboardResult;
export function buildUsageHeatmap(ledgerEntries: UsageLedgerEntry[], observations?: UsageLedgerEntry[], options?: Record<string, any>): UsageHeatmapResult;
export function resolveModelContextLimit(model: string | null, hostLimit?: number | null): ContextCapacitySnapshot['limitInfo'];
export function computeContextCapacity(params: Record<string, any>): ContextCapacitySnapshot;
export function compareModelPerformance(records: any[], options?: Record<string, any>): ModelComparisonResult;
