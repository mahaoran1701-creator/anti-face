/**
 * Anti Face - 遥测数据源
 * 指标按数据源、窗口、会话和请求隔离。没有证据时返回 unknown/null，不用 idle 或 0 充当事实。
 */

const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const {
  createInitialTaskState,
  taskStateReducer,
  markStateStale,
  TERMINAL_PHASES
} = require('../core/state-machine.cjs');
const {
  calculateOutputLatency,
  calculateAverageSpeed,
  RollingSpeedCalculator,
  calculateInputAndCache,
  calculateOutputAndReasoning
} = require('../core/metrics.cjs');
const {
  computeContextCapacity,
  buildHourlyBucketsFromLedger,
  AnomalyTracker
} = require('../core/usage-analytics.cjs');
const { deriveTaskCategoryFromTools } = require('./usage-ledger.cjs');
const { summarizeTranscriptUsage } = require('./transcript-usage.cjs');

function blankMetrics(provenance = 'real') {
  return {
    latencyMs: null,
    rollingSpeed: null,
    rollingSpeedStatus: 'unavailable',
    averageSpeedToks: null,
    inputTokens: null,
    cachedInputTokens: null,
    totalInput: null,
    cacheRate: null,
    outputTokens: null,
    reasoningTokens: null,
    totalOutput: null,
    visibleOutput: null,
    totalTokens: null,
    model: null,
    project: null,
    targetId: null,
    targetTitle: null,
    connectionStatus: 'detached',
    provenance,
    isStale: false,
    lastUpdated: null,
    unavailableReason: null,
    usageScope: null,
    contextCapacity: computeContextCapacity({
      measurementKind: 'unavailable',
      unavailableReason: provenance === 'fixture' ? null : '尚未观测'
    })
  };
}

class TelemetryManager {
  constructor(deps = {}) {
    this.themeService = deps.themeService;
    this.historyStorage = deps.historyStorage;
    this.usageLedger = deps.usageLedger || null;
    this.onAnomalyDetected = deps.onAnomalyDetected || null;
    this.anomalyTracker = deps.anomalyTracker || new AnomalyTracker({ now: deps.wallNow || (() => Date.now()) });
    this.wallNow = deps.wallNow || (() => (this.anomalyTracker?.now ? this.anomalyTracker.now() : Date.now()));
    this._anomalyHydrated = false;
    this.appDataDir = deps.appDataDir || (
      process.env.USERPROFILE
        ? path.join(process.env.USERPROFILE, '.gemini', 'antigravity')
        : null
    );
    this.staleAfterMs = deps.staleAfterMs ?? 30000;
    this.statsObservedMs = null;
    this.monotonicNow = deps.monotonicNow || (() => performance.now());
    this.mode = 'host';
    this.selectedTargetId = null;
    this.speedCalculator = new RollingSpeedCalculator(5);
    this.currentState = createInitialTaskState();
    this.currentState.phase = 'unknown';
    this.currentState.unavailableReason = '尚未观测';
    this.currentMetrics = blankMetrics('real');
    this.currentMetrics.unavailableReason = '尚未观测';
    this.savedRequestIds = new Set();
    this.pendingArchive = new Map();
    this.statsCacheKey = null;
    this.statsObservedMs = null;
    this.transcriptKey = null;
    this.sawFinalTokens = false;
    this._lastTranscriptContext = null;
    this._lastTranscriptUsage = null;
    this._latestTranscriptTurn = null;
    this._lastStatsSessions = new Map();
    this._hostContextLimit = null;
    this._runSummaryByConvo = new Map();
    this._taskNotifyMeta = { sourceId: 'antigravity-transcript', confidence: 'unknown', transitionId: null, sourceCapabilities: null };
    this._readRunSummary = deps.readRunSummary || (convoId => this._defaultReadRunSummary(convoId));
    this._readCdpUiState = deps.readCdpUiState || (targetId => this._defaultReadCdpUiState(targetId));
    this._generation = 0;
    this._inTick = false;
    this._stopped = false;
    this.activeTimer = null;
    this._readFile = deps.readFile || (file => fs.readFile(file, 'utf8'));
  }

  _now() {
    return this.monotonicNow();
  }

  _resetObservation(provenance) {
    this.speedCalculator.reset();
    this.currentState = createInitialTaskState();
    this.currentState.phase = provenance === 'fixture' ? 'idle' : 'unknown';
    this.currentState.unavailableReason = provenance === 'fixture' ? null : '尚未观测';
    this.currentMetrics = blankMetrics(provenance);
    this.currentMetrics.unavailableReason = provenance === 'fixture' ? null : '尚未观测';
    this.statsCacheKey = null;
    this.statsObservedMs = null;
    this.transcriptKey = null;
    this.sawFinalTokens = false;
    this._lastTranscriptContext = null;
    this._lastTranscriptUsage = null;
    this._latestTranscriptTurn = null;
    this._hostContextLimit = null;
    this._taskNotifyMeta = { sourceId: 'antigravity-transcript', confidence: 'unknown', transitionId: null, sourceCapabilities: null };
    this.pendingArchive.clear();
  }

  setMode(mode) {
    if (!['host', 'fixture'].includes(mode)) return;
    if (mode === this.mode) return;
    this._generation += 1;
    this.mode = mode;
    this._resetObservation(mode === 'fixture' ? 'fixture' : 'real');
    if (mode === 'fixture') this._setupFixture();
  }

  setTarget(targetId) {
    const next = targetId || null;
    if (next === this.selectedTargetId) return;
    this.selectedTargetId = next;
    this._generation += 1;
    if (this.mode !== 'fixture') this._resetObservation('real');
  }

  _setupFixture() {
    this.currentMetrics = {
      ...blankMetrics('fixture'),
      latencyMs: 800,
      rollingSpeed: 14.5,
      rollingSpeedStatus: 'valid',
      averageSpeedToks: 16.2,
      inputTokens: 1200,
      cachedInputTokens: 480,
      totalInput: 1680,
      cacheRate: 28.6,
      outputTokens: 520,
      reasoningTokens: 150,
      totalOutput: 520,
      visibleOutput: 370,
      totalTokens: 2200,
      model: 'Gemini 3.8 Flash (High) [模拟数据]',
      project: 'anti_face [演示]',
      targetId: 'fixture-target',
      targetTitle: 'Anti Face Studio (Fixture)',
      connectionStatus: 'ready',
      provenance: 'fixture',
      isStale: false,
      lastUpdated: new Date().toISOString(),
      unavailableReason: null,
      contextCapacity: computeContextCapacity({
        model: 'Gemini 3.8 Flash (High) [模拟数据]',
        requestInputTokens: 1200,
        requestCachedTokens: 480,
        requestOutputTokens: 520,
        sessionTotalTokens: 2200,
        sessionOutputTokens: 520,
        sessionCachedTokens: 480,
        measurementKind: 'fixture',
        source: '模拟遥测数据 (Fixture)',
        updatedAt: new Date().toISOString()
      })
    };
    this.currentState.phase = 'generating';
    this.currentState.taskId = 'fixture-task-001';
    this.currentState.unavailableReason = null;
    this.currentState.observedStartMs = this._now();
    this.sawFinalTokens = true;
  }

  start(intervalMs = 2000) {
    this.stop();
    this._stopped = false;
    this.activeTimer = setInterval(() => {
      void this.tick();
    }, intervalMs);
    void this.tick();
  }

  stop() {
    this._generation += 1;
    this._stopped = true;
    if (this.activeTimer) {
      clearInterval(this.activeTimer);
      this.activeTimer = null;
    }
    this.speedCalculator.reset();
  }

  _markDisconnected(reason) {
    this.statsCacheKey = null;
    this.transcriptKey = null;
    this.currentMetrics.connectionStatus = 'detached';
    this.currentMetrics.isStale = true;
    this.currentMetrics.unavailableReason = reason;
    this.currentMetrics.rollingSpeedStatus = 'stale';
    this.currentState = markStateStale(this.currentState);
    this.currentState.unavailableReason = reason;
  }

  _clearStale() {
    this.currentMetrics.isStale = false;
    if (this.currentState.isStale) {
      this.currentState = { ...this.currentState, isStale: false, activeTools: this.currentState.activeTools };
    }
  }

  async tick() {
    if (this._inTick || this._stopped) return this.getState();
    this._inTick = true;
    const generation = this._generation;
    const mode = this.mode;
    const selected = this.selectedTargetId;
    const stale = () => generation !== this._generation || mode !== this.mode || selected !== this.selectedTargetId || this._stopped;
    try {
      if (mode === 'fixture') return this.getState();
      const hostStatus = this.themeService?.status || { state: 'detached' };
      let targets = [];
      try {
        targets = await this.themeService?.listTargets().catch(() => []) || [];
      } catch {
        targets = [];
      }
      if (stale()) return this.getState();
      if (!this.themeService) {
        this.currentMetrics.unavailableReason = this.currentMetrics.unavailableReason || '未连接遥测数据源';
        return this.getState();
      }
      const chosen = selected
        ? targets.find(target => target.id === selected) || null
        : (targets.find(target => target.isCurrent) || targets[0] || null);
      if (selected && !chosen) {
        this._resetObservation('real');
        this._markDisconnected('所选窗口已消失');
        this.currentState.phase = 'unknown';
        return this.getState();
      }
      if (!chosen || hostStatus.state === 'detached') {
        this._markDisconnected(chosen ? '宿主连接已断开' : '没有可观测的窗口');
        this.currentState.phase = this.currentState.phase === 'idle' ? 'unknown' : this.currentState.phase;
        if (!this.currentState.taskId) this.currentState.phase = 'unknown';
        return this.getState();
      }
      this.currentMetrics.connectionStatus = hostStatus.state;
      this.currentMetrics.targetId = chosen.id;
      this.currentMetrics.targetTitle = chosen.title;
      let activeConvoId = null;
      if (chosen.url) {
        const match = /\/c\/([a-zA-Z0-9-]+)/.exec(chosen.url);
        if (match) activeConvoId = match[1];
      }
      if (!activeConvoId || !this.appDataDir) {
        this._resetObservation('real');
        this.currentMetrics.targetId = chosen.id;
        this.currentMetrics.targetTitle = chosen.title;
        this.currentMetrics.connectionStatus = hostStatus.state;
        this.currentMetrics.unavailableReason = !activeConvoId ? '无法识别会话' : '没有日志目录';
        this.currentState = createInitialTaskState();
        this.currentState.phase = 'unknown';
        this.currentState.unavailableReason = this.currentMetrics.unavailableReason;
        this.sawFinalTokens = false;
        return this.getState();
      }
      if (this.currentState.conversationId && this.currentState.conversationId !== activeConvoId) {
        this._resetObservation('real');
        this.currentMetrics.connectionStatus = hostStatus.state;
        this.currentMetrics.targetId = chosen.id;
        this.currentMetrics.targetTitle = chosen.title;
      }
      if (stale()) return this.getState();
      const transcriptEvidence = await this._pollTranscript(activeConvoId, chosen.id, generation);
      if (stale()) return this.getState();
      await this._pollRunSummaryAndUi(activeConvoId, chosen.id, generation);
      if (stale()) return this.getState();
      if (TERMINAL_PHASES.has(this.currentState.phase) && this._latestTranscriptTurn && this._taskNotifyMeta.confidence === 'verified') {
        await this._archiveTurn(this._latestTranscriptTurn, activeConvoId, generation, this.currentState.phase);
        if (stale()) return this.getState();
      }
      const statsEvidence = await this._pollStatsCache(activeConvoId, chosen.id, generation);
      if (stale()) return this.getState();
      await this._pollTranscriptUsage(activeConvoId, generation);
      if (stale()) return this.getState();
      // Zero-usage evidence is recorded by the ledger from valid counter
      // observations, never inferred just because a window is reachable.
      if (statsEvidence) {
        this.currentMetrics.isStale = false;
        this.statsObservedMs = this._now();
        this.currentMetrics.lastUpdated = new Date().toISOString();
      } else if (this.statsObservedMs != null && this._now() - this.statsObservedMs >= this.staleAfterMs) {
        this.currentMetrics.isStale = true;
      }
      if (!transcriptEvidence && this.currentState.lastUpdateMonotonicMs != null && this._now() - this.currentState.lastUpdateMonotonicMs >= this.staleAfterMs) {
        this.currentState = markStateStale(this.currentState);
      }
    } catch {
      if (!stale()) this._markDisconnected('读取遥测失败');
    } finally {
      this._inTick = false;
    }
    return this.getState();
  }

  _splitTurns(convoId, events) {
    const turns = [];
    let current = null;
    let index = 0;
    for (const event of events) {
      if (event.type === 'USER_INPUT' || !current) {
        if (current) turns.push(current);
        current = { id: `${convoId}:turn:${index}`, events: [event] };
        index += 1;
      } else {
        current.events.push(event);
      }
    }
    if (current) turns.push(current);
    return turns;
  }

  _phaseForTurn(turn) {
    const last = turn.events[turn.events.length - 1];
    if (!last || !last.type) {
      return { phase: 'unknown', reason: '日志事件无法识别' };
    }
    if (last.type === 'USER_INPUT') {
      return { phase: 'running', reason: null };
    }
    if (last.type === 'ERROR_MESSAGE' || last.status === 'FAILED' || last.status === 'ERROR') {
      return { phase: 'failed', reason: null };
    }
    if (last.status === 'CANCELLED' || last.status === 'CANCELED') {
      return { phase: 'cancelled', reason: null };
    }
    if (last.status === 'WAITING_USER' || last.status === 'WAITING_FOR_USER' || last.status === 'PENDING_APPROVAL') {
      return { phase: 'waiting_user', reason: null };
    }
    if (last.type === 'PLANNER_RESPONSE') {
      const tools = Array.isArray(last.tool_calls) ? last.tool_calls : [];
      if (tools.length > 0 && last.status !== 'DONE') {
        return { phase: 'tool_running', reason: null };
      }
      if (last.status === 'DONE') {
        return { phase: 'unknown', reason: '单个模型步骤已结束，不能据此判断整个任务已完成' };
      }
      return { phase: 'generating', reason: null };
    }
    return { phase: 'unknown', reason: '无法从日志判断任务阶段' };
  }

  _cancelled(generation) {
    return generation != null && generation !== this._generation;
  }

  async _pollTranscript(convoId, targetId, generation) {
    if (this.currentState.conversationId && this.currentState.conversationId !== convoId) {
      this._resetObservation('real');
    }
    this._lastTranscriptUsage = null;
    this._latestTranscriptTurn = null;
    const transcriptPath = path.join(this.appDataDir, 'brain', convoId, '.system_generated', 'logs', 'transcript.jsonl');
    if (!fsSync.existsSync(transcriptPath)) {
      this._lastTranscriptContext = {
        requestInputTokens: null,
        requestCachedTokens: null,
        requestOutputTokens: null,
        measurementKind: 'unavailable',
        source: null,
        updatedAt: null,
        unavailableReason: '无可用日志，无法取得当前请求上下文。'
      };
      this._refreshContextCapacity();
      this.currentState = createInitialTaskState(null, convoId);
      this.currentState.phase = 'unknown';
      this.currentState.unavailableReason = '无可用日志';
      this.currentMetrics.unavailableReason = '无可用日志';
      this.currentMetrics.latencyMs = null;
      return false;
    }
    let content;
    try {
      content = await this._readFile(transcriptPath);
    } catch {
      if (this._cancelled(generation)) return false;
      this._lastTranscriptContext = {
        requestInputTokens: null,
        requestCachedTokens: null,
        requestOutputTokens: null,
        measurementKind: 'unavailable',
        source: null,
        updatedAt: null,
        unavailableReason: '日志读取失败，无法取得当前请求上下文。'
      };
      this._refreshContextCapacity();
      this.currentMetrics.latencyMs = null;
      this.currentState = markStateStale(this.currentState);
      this.currentState.unavailableReason = '日志读取失败';
      this.currentMetrics.unavailableReason = '日志读取失败';
      return false;
    }
    if (this._cancelled(generation)) return false;
    const lines = content.split('\n');
    const events = [];
    let corrupt = 0;
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const event = JSON.parse(trimmed);
        if (!event || typeof event !== 'object' || typeof event.type !== 'string') throw new Error('Invalid event');
        events.push(event);
      } catch {
        corrupt += 1;
      }
    }
    if (events.length === 0) {
      this._lastTranscriptContext = {
        requestInputTokens: null,
        requestCachedTokens: null,
        requestOutputTokens: null,
        measurementKind: 'unavailable',
        source: null,
        updatedAt: null,
        unavailableReason: corrupt ? '日志损坏，无法取得当前请求上下文。' : '无可用日志，无法取得当前请求上下文。'
      };
      this._refreshContextCapacity();
      this.currentMetrics.latencyMs = null;
      this.currentState = createInitialTaskState(null, convoId);
      this.currentState.phase = 'unknown';
      this.currentState.unavailableReason = corrupt ? '日志损坏' : '无可用日志';
      this.currentMetrics.unavailableReason = this.currentState.unavailableReason;
      return false;
    }
    const key = `transcript|${targetId}|${convoId}|${events.length}|${corrupt}|${JSON.stringify(events[events.length - 1])}`;
    const changed = key !== this.transcriptKey;
    this.transcriptKey = key;
    const turns = this._splitTurns(convoId, events);
    const latest = turns[turns.length - 1];
    this._latestTranscriptTurn = latest;
    if (!corrupt) this._lastTranscriptUsage = summarizeTranscriptUsage(events, convoId);
    this._lastTranscriptContext = this._extractTranscriptContext(latest?.events || []);
    this._refreshContextCapacity();
    const interpreted = this._phaseForTurn(latest);
    const now = this._now();
    const step = latest.events[latest.events.length - 1]?.step_index ?? events.length;
    let state = this.currentState;
    if (state.taskId !== latest.id) {
      state = taskStateReducer(state, {
        type: 'task_started',
        taskId: latest.id,
        conversationId: convoId,
        sequence: step,
        monotonicMs: now,
        isIntermediateObservation: true
      }, now);
    }
    if (changed) state = taskStateReducer(state, {
      phase: interpreted.phase,
      taskId: latest.id,
      conversationId: convoId,
      sequence: step
    }, now);
    state.unavailableReason = !changed && TERMINAL_PHASES.has(state.phase) && this._taskNotifyMeta.confidence === 'verified'
      ? null : interpreted.reason;
    this.currentState = state;
    this.currentMetrics.latencyMs = this._turnLatency(latest);
    if (corrupt > 0) this.currentMetrics.unavailableReason = '日志含损坏行，阶段仅基于完整行';
    else if (interpreted.reason) this.currentMetrics.unavailableReason = interpreted.reason;
    else this.currentMetrics.unavailableReason = null;
    for (const turn of turns.slice(0, -1)) {
      await this._archiveTurn(turn, convoId, generation);
      if (this._cancelled(generation)) return changed;
    }
    if (TERMINAL_PHASES.has(interpreted.phase)) {
      await this._archiveTurn(latest, convoId, generation);
    }
    return changed;
  }

  // This is a log observation interval, not token-level time to first output.
  _turnLatency(turn) {
    const input = turn.events.find(event => event.type === 'USER_INPUT');
    const response = turn.events.find(event => event.type === 'PLANNER_RESPONSE');
    const start = Date.parse(input?.created_at);
    const end = Date.parse(response?.created_at);
    return Number.isFinite(start) && Number.isFinite(end) && end >= start
      ? calculateOutputLatency(start, end) : null;
  }

  _extractTranscriptContext(turnEvents) {
    // 严格绑定当前轮次：绝不跨越最新 USER_INPUT 回查上一轮规划响应
    let minIndex = 0;
    for (let i = turnEvents.length - 1; i >= 0; i--) {
      if (turnEvents[i]?.type === 'USER_INPUT') {
        minIndex = i + 1;
        break;
      }
    }
    for (let i = turnEvents.length - 1; i >= minIndex; i--) {
      const ev = turnEvents[i];
      if (ev?.type === 'PLANNER_RESPONSE' && typeof ev.input_tokens === 'number' && Number.isFinite(ev.input_tokens) && ev.input_tokens >= 0) {
        const stepLabel = ev.step_index != null ? `step #${ev.step_index}` : `line #${i + 1}`;
        return {
          requestInputTokens: Math.round(ev.input_tokens),
          requestCachedTokens: typeof ev.cache_read_tokens === 'number' && Number.isFinite(ev.cache_read_tokens) && ev.cache_read_tokens >= 0
            ? Math.round(ev.cache_read_tokens)
            : 0,
          requestOutputTokens: typeof ev.output_tokens === 'number' && Number.isFinite(ev.output_tokens) && ev.output_tokens >= 0
            ? Math.round(ev.output_tokens)
            : null,
          measurementKind: 'measured',
          source: `transcript.jsonl (${stepLabel})`,
          updatedAt: ev.created_at || new Date().toISOString(),
          unavailableReason: null
        };
      }
    }
    return {
      requestInputTokens: null,
      requestCachedTokens: null,
      requestOutputTokens: null,
      measurementKind: 'unavailable',
      source: null,
      updatedAt: null,
      unavailableReason: '当前请求尚未收到含单步输入 Token 的模型响应，不能沿用上一轮上下文或会话累计值。'
    };
  }

  _refreshContextCapacity() {
    if (this.mode === 'fixture') return;
    const ctx = this._lastTranscriptContext || {
      requestInputTokens: null,
      requestCachedTokens: null,
      requestOutputTokens: null,
      measurementKind: 'unavailable',
      source: null,
      updatedAt: null,
      unavailableReason: this.currentMetrics.unavailableReason || '尚未观测到当前请求上下文。'
    };
    this.currentMetrics.contextCapacity = computeContextCapacity({
      model: this.currentMetrics.model,
      hostLimit: this._hostContextLimit,
      requestInputTokens: ctx.requestInputTokens,
      requestCachedTokens: ctx.requestCachedTokens,
      requestOutputTokens: ctx.requestOutputTokens,
      sessionTotalTokens: this.currentMetrics.totalTokens,
      sessionOutputTokens: this.currentMetrics.outputTokens,
      sessionCachedTokens: this.currentMetrics.cachedInputTokens,
      measurementKind: ctx.measurementKind,
      source: ctx.source,
      updatedAt: ctx.updatedAt,
      unavailableReason: ctx.unavailableReason
    });
  }

  _clearUsage(reason = null) {
    const blank = blankMetrics('real');
    for (const key of ['model', 'project', 'inputTokens', 'cachedInputTokens', 'outputTokens', 'reasoningTokens', 'totalTokens', 'totalInput', 'totalOutput', 'visibleOutput', 'cacheRate', 'averageSpeedToks', 'lastUpdated', 'usageScope']) {
      this.currentMetrics[key] = blank[key];
    }
    this._hostContextLimit = null;
    this.currentMetrics.unavailableReason = reason;
    this.currentMetrics.isStale = !!reason;
    this.sawFinalTokens = false;
    this.statsObservedMs = null;
    this._refreshContextCapacity();
  }

  async _archiveTurn(turn, convoId, generation, verifiedPhase = null) {
    if (!this.historyStorage?.enabled || this.savedRequestIds.has(turn.id) || this.pendingArchive.has(turn.id)) return;
    if (this._cancelled(generation)) return;
    const interpreted = this._phaseForTurn(turn);
    const sessionMeta = this._lastStatsSessions?.get(convoId) || null;
    const toolNames = [];
    let stepInputSum = 0;
    let stepCachedSum = 0;
    let stepOutputSum = 0;
    let hasStepInput = false;
    let hasStepCached = false;
    let hasStepOutput = false;
    let firstTs = null;
    let lastTs = null;

    for (const ev of turn.events || []) {
      const ts = ev?.created_at ? Date.parse(ev.created_at) : NaN;
      if (Number.isFinite(ts)) {
        if (firstTs == null || ts < firstTs) firstTs = ts;
        if (lastTs == null || ts > lastTs) lastTs = ts;
      }
      if (Array.isArray(ev?.tool_calls)) {
        for (const tc of ev.tool_calls) {
          const name = tc?.name || tc?.function?.name || tc?.tool;
          if (typeof name === 'string' && name) toolNames.push(name);
        }
      }
      if (ev?.type === 'PLANNER_RESPONSE') {
        if (typeof ev.input_tokens === 'number' && Number.isFinite(ev.input_tokens) && ev.input_tokens >= 0) {
          stepInputSum += Math.round(ev.input_tokens);
          hasStepInput = true;
        }
        if (typeof ev.cache_read_tokens === 'number' && Number.isFinite(ev.cache_read_tokens) && ev.cache_read_tokens >= 0) {
          stepCachedSum += Math.round(ev.cache_read_tokens);
          hasStepCached = true;
        }
        if (typeof ev.output_tokens === 'number' && Number.isFinite(ev.output_tokens) && ev.output_tokens >= 0) {
          stepOutputSum += Math.round(ev.output_tokens);
          hasStepOutput = true;
        }
      }
    }

    const durationSeconds = firstTs != null && lastTs != null && lastTs >= firstTs
      ? Math.round((lastTs - firstTs) / 1000)
      : null;
    const avgSpeed = hasStepOutput && durationSeconds != null && durationSeconds > 0
      ? calculateAverageSpeed(stepOutputSum, durationSeconds)
      : null;

    const record = {
      taskId: turn.id,
      requestId: turn.id,
      conversationId: convoId,
      occurredAt: turn.events.find(event => event.type === 'USER_INPUT')?.created_at || null,
      model: sessionMeta?.model || 'unknown',
      project: sessionMeta?.project || '未知项目',
      taskCategory: deriveTaskCategoryFromTools(toolNames),
      status: verifiedPhase || interpreted.phase,
      terminalEvidence: verifiedPhase || interpreted.phase === 'failed' || interpreted.phase === 'cancelled' ? 'verified' : 'step_only',
      durationSeconds,
      latencyMs: this._turnLatency(turn),
      averageSpeedToks: avgSpeed,
      inputTokens: hasStepInput ? stepInputSum : null,
      cachedInputTokens: hasStepCached ? stepCachedSum : null,
      outputTokens: hasStepOutput ? stepOutputSum : null,
      reasoningTokens: null,
      totalTokens: hasStepInput && hasStepOutput ? stepInputSum + (hasStepCached ? stepCachedSum : 0) + stepOutputSum : null,
      attempts: null, // Transcript planner steps do not identify request attempts.
      isComplete: false,
      provenance: 'real'
    };
    try {
      const saved = await this.historyStorage.appendRecord(record, { ifAbsent: true });
      if (this._cancelled(generation)) return;
      if (saved) this.savedRequestIds.add(turn.id);
    } catch {
      // 写入失败不打标，下一轮还可以重试
    }
  }

  async _pollStatsCache(convoId, targetId, generation) {
    const statsPath = path.join(this.appDataDir, 'antigravity_stats_cache.json');
    if (!fsSync.existsSync(statsPath)) {
      this.statsCacheKey = null;
      this._clearUsage('没有统计缓存');
      return false;
    }
    let stat;
    try {
      stat = await fs.stat(statsPath);
    } catch {
      this.statsCacheKey = null;
      this._clearUsage('统计缓存无法读取');
      return false;
    }
    const version = `${stat.mtimeMs}:${stat.size}`;
    const key = `stats|${targetId}|${convoId}|${version}`;
    if (key === this.statsCacheKey && this.currentMetrics.model) return false;
    let data;
    try {
      data = JSON.parse(await this._readFile(statsPath));
    } catch {
      if (this._cancelled(generation)) return false;
      this.statsCacheKey = null;
      this._clearUsage('统计缓存损坏');
      return false;
    }
    if (this._cancelled(generation)) return false;
    this.statsCacheKey = key;
    if (data?.sessions && typeof data.sessions === 'object') {
      const nextMap = new Map();
      for (const [sid, sess] of Object.entries(data.sessions)) {
        if (sess && typeof sess === 'object') {
          nextMap.set(sess.convo_id || sid, {
            model: sess.model || null,
            project: sess.project || null,
            contextLimit: typeof sess.context_limit === 'number'
              ? sess.context_limit
              : (typeof sess.max_context_tokens === 'number' ? sess.max_context_tokens : null)
          });
        }
      }
      this._lastStatsSessions = nextMap;
    }

    const session = data?.sessions?.[convoId];
    this._clearUsage();
    if (!session || typeof session !== 'object') {
      this._clearUsage('该会话没有统计');
      return false;
    }
    this.currentMetrics.model = session.model || null;
    this.currentMetrics.project = session.project || null;
    this._hostContextLimit = typeof session.context_limit === 'number'
      ? session.context_limit
      : (typeof session.max_context_tokens === 'number' ? session.max_context_tokens : null);
    this.currentMetrics.inputTokens = session.input_tokens != null ? session.input_tokens : null;
    this.currentMetrics.cachedInputTokens = session.cached_tokens != null ? session.cached_tokens : null;
    this.currentMetrics.outputTokens = session.output_tokens != null ? session.output_tokens : null;
    this.currentMetrics.reasoningTokens = session.thinking_tokens != null ? session.thinking_tokens : null;
    this.currentMetrics.totalTokens = session.total_tokens != null ? session.total_tokens : null;
    const hasTokens = ['input_tokens', 'cached_tokens', 'output_tokens', 'thinking_tokens', 'total_tokens']
      .some(field => session[field] != null);
    this.sawFinalTokens = hasTokens;
    if (session.input_tokens != null || session.cached_tokens != null) {
      const input = calculateInputAndCache(session.input_tokens, session.cached_tokens, false);
      this.currentMetrics.totalInput = input.totalInput;
      this.currentMetrics.cacheRate = input.cacheRate;
    }
    if (session.output_tokens != null || session.thinking_tokens != null) {
      const output = calculateOutputAndReasoning(session.output_tokens, session.thinking_tokens, true);
      this.currentMetrics.totalOutput = output.totalOutput;
      this.currentMetrics.visibleOutput = output.visibleOutput;
    }
    if (session.output_tokens != null && session.duration_sec != null && session.duration_sec > 0) {
      this.currentMetrics.averageSpeedToks = calculateAverageSpeed(session.output_tokens, session.duration_sec);
    } else {
      this.currentMetrics.averageSpeedToks = null;
    }
    this.currentMetrics.usageScope = 'conversation';
    this.currentMetrics.rollingSpeed = null;
    this.currentMetrics.rollingSpeedStatus = 'unavailable';
    this._refreshContextCapacity();

    if (this.historyStorage?.enabled && this.usageLedger && this.mode === 'host') {
      try {
        if (!this._anomalyHydrated) {
          const existingAnom = await this.usageLedger.loadAnomalies();
          this.anomalyTracker.hydrateSeen(existingAnom.map(a => a.dedupeKey).filter(Boolean));
          this._anomalyHydrated = true;
        }
        const preLoad = await this.usageLedger.loadAll();
        const isInitialBackfill = preLoad.ledgerEntries.length === 0;
        const nowMs = this.wallNow();
        const synced = await this.usageLedger.syncStatsCache(data, { nowMs });
        const { ledgerEntries } = synced.length > 0 ? await this.usageLedger.loadAll() : preLoad;
        const hourlyBuckets = buildHourlyBucketsFromLedger(ledgerEntries, 'real');
        const sessionEndMs = typeof session.mtime === 'number' && Number.isFinite(session.mtime)
          ? Math.round(session.mtime * 1000)
          : null;
        const maxAge = this.anomalyTracker.notifyMaxAgeMs ?? 2 * 3600 * 1000;
        const sessionIsFresh = sessionEndMs != null && (nowMs - sessionEndMs) <= maxAge && (nowMs - sessionEndMs) >= -60000;
        const activeSess = !isInitialBackfill && sessionIsFresh && this.currentMetrics.totalInput != null && this.currentMetrics.cacheRate != null
          ? {
              convoId,
              model: this.currentMetrics.model,
              project: this.currentMetrics.project,
              totalInput: this.currentMetrics.totalInput,
              cacheRate: this.currentMetrics.cacheRate
            }
          : null;
        const anomalies = this.anomalyTracker.evaluate(hourlyBuckets, activeSess, {
          provenance: 'real',
          isInitialBackfill
        });
        if (anomalies.length > 0) {
          const savedAnom = await this.usageLedger.recordAnomalies(anomalies);
          for (const a of savedAnom) {
            if (a.shouldNotifySystem) {
              this.onAnomalyDetected?.(a);
            }
          }
        }
      } catch {
        // 账本/异常检测非致命错误，不阻塞主遥测读取
      }
    }
    return true;
  }

  async _pollTranscriptUsage(convoId, generation) {
    const session = this._lastTranscriptUsage;
    // Prefer the native cache whenever it contains this conversation. Both
    // adapters share the same conversation watermark, never two baselines.
    if (!session || session.convo_id !== convoId || this._lastStatsSessions.has(convoId) || this._cancelled(generation)) return;
    const m = this.currentMetrics;
    m.inputTokens = session.input_tokens;
    m.cachedInputTokens = session.cached_tokens;
    m.outputTokens = session.output_tokens;
    const complete = [m.inputTokens, m.cachedInputTokens, m.outputTokens].every(v => v != null);
    m.totalInput = m.inputTokens != null && m.cachedInputTokens != null ? m.inputTokens + m.cachedInputTokens : null;
    m.totalTokens = complete ? m.totalInput + m.outputTokens : null;
    m.totalOutput = m.outputTokens;
    m.cacheRate = m.totalInput > 0 ? Math.round(m.cachedInputTokens / m.totalInput * 1000) / 10 : null;
    m.usageScope = 'conversation';
    m.lastUpdated = new Date(session.mtime * 1000).toISOString();
    m.unavailableReason = '日志已报告步骤累计；宿主会话缓存缺失，模型、价格和完整任务时长不可用。';
    m.isStale = false;
    this.sawFinalTokens = complete;
    this._refreshContextCapacity();
    if (!this.historyStorage?.enabled || !this.usageLedger || this.mode !== 'host') return;
    try {
      const before = await this.usageLedger.loadAll();
      if (this._cancelled(generation)) return;
      // A previously imported native counter must never be rebased from a
      // potentially incomplete transcript after that cache disappears.
      if (before.ledgerEntries.some(e => e.convoId === convoId && e.source !== 'antigravity_transcript')) return;
      const added = await this.usageLedger.syncStatsCache({ sessions: { [convoId]: session } }, {
        nowMs: this.wallNow(), source: 'antigravity_transcript'
      });
      if (this._cancelled(generation) || !added.length) return;
      if (!this._anomalyHydrated) {
        const existing = await this.usageLedger.loadAnomalies();
        this.anomalyTracker.hydrateSeen(existing.map(a => a.dedupeKey).filter(Boolean));
        this._anomalyHydrated = true;
      }
      const { ledgerEntries } = await this.usageLedger.loadAll();
      const anomalies = this.anomalyTracker.evaluate(buildHourlyBucketsFromLedger(ledgerEntries, 'real'), null, {
        provenance: 'real', isInitialBackfill: before.ledgerEntries.length === 0
      });
      if (this._cancelled(generation)) return;
      const saved = anomalies.length ? await this.usageLedger.recordAnomalies(anomalies) : [];
      for (const anomaly of saved) if (anomaly.shouldNotifySystem) this.onAnomalyDetected?.(anomaly);
    } catch {
      // Read-only telemetry remains available even if local persistence fails.
    }
  }

  getState() {
    let observedSeconds = null;
    let durationKind = 'unavailable';
    if (this.currentState.frozenElapsedMs != null) {
      observedSeconds = Math.floor(this.currentState.frozenElapsedMs / 1000);
      durationKind = 'frozen';
    } else if (this.currentState.observedStartMs != null) {
      observedSeconds = Math.max(0, Math.floor((this._now() - this.currentState.observedStartMs) / 1000));
      durationKind = 'observed';
    }
    const reason = this.currentState.unavailableReason || this.currentMetrics.unavailableReason;
    return {
      taskState: {
        phase: this.currentState.phase,
        taskId: this.currentState.taskId,
        conversationId: this.currentState.conversationId,
        activeToolsCount: this.currentState.activeTools?.size || 0,
        isStale: !!this.currentState.isStale,
        observedSeconds,
        durationKind,
        unavailableReason: this.currentState.unavailableReason || null,
        lastUpdateIso: this.currentState.lastUpdateIso,
        sourceId: this._taskNotifyMeta?.sourceId || 'antigravity-transcript',
        confidence: this._taskNotifyMeta?.confidence || 'unknown',
        transitionId: this._taskNotifyMeta?.transitionId || null,
        sourceCapabilities: this._taskNotifyMeta?.sourceCapabilities || null
      },
      metrics: { ...this.currentMetrics },
      capabilities: {
        streamingSpeed: false,
        streamingExplanation: this.mode === 'fixture'
          ? '当前是测试模拟数据，不代表真实宿主。'
          : '宿主当前版本未提供逐 Token 流式时间戳；没有完整起点时只标注已观测耗时。',
        finalTokens: this.mode === 'fixture' ? false : this.sawFinalTokens === true,
        cacheRate: this.currentMetrics.cacheRate != null,
        provenance: this.currentMetrics.provenance,
        unavailableReason: reason || null
      }
    };
  }

  _defaultReadRunSummary(convoId) {
    if (!this.appDataDir || !convoId) return null;
    const dbPath = path.join(this.appDataDir, 'conversation_summaries.db');
    if (!fsSync.existsSync(dbPath)) return null;
    let db;
    try {
      const { DatabaseSync } = require('node:sqlite');
      db = new DatabaseSync(dbPath, { readOnly: true });
      const row = db.prepare(
        'SELECT status, not_fully_idle, killed, step_count, last_modified_time FROM conversation_summaries WHERE conversation_id = ?'
      ).get(convoId);
      if (!row) return null;
      return {
        status: row.status || null,
        notFullyIdle: Number(row.not_fully_idle) === 1,
        killed: Number(row.killed) === 1,
        stepCount: typeof row.step_count === 'number' ? row.step_count : null,
        lastModifiedTime: row.last_modified_time || null
      };
    } catch {
      return null;
    } finally {
      try { db?.close?.(); } catch {}
    }
  }

  async _defaultReadCdpUiState(targetId) {
    const client = this.themeService?.targets?.get?.(targetId)?.client;
    if (!client || typeof client.evaluate !== 'function') return null;
    try {
      const expr = `(() => {
        const btns = Array.from(document.querySelectorAll('button'));
        let hasApprove = false;
        let hasReject = false;
        for (const b of btns) {
          if (b.disabled || b.offsetParent === null) continue;
          const label = (b.textContent || b.getAttribute('aria-label') || '').trim();
          if (/^(Accept|Allow|Approve|Confirm|Run|Run command|允许|确认|批准|接受|继续执行)$/i.test(label)) hasApprove = true;
          if (/^(Reject|Deny|Cancel|Decline|拒绝|取消)$/i.test(label)) hasReject = true;
        }
        return { needsUserAction: hasApprove && hasReject };
      })()`;
      const res = await client.evaluate(expr);
      return res && typeof res === 'object' ? { needsUserAction: res.needsUserAction === true } : null;
    } catch {
      return null;
    }
  }

  getNotificationCapabilities() {
    const hasSummaryDb = !!this.appDataDir && fsSync.existsSync(path.join(this.appDataDir, 'conversation_summaries.db'));
    return {
      supportsTaskCompleted: hasSummaryDb,
      supportsTaskFailed: true,
      supportsTaskInterrupted: true,
      supportsWaitingUser: true
    };
  }

  async _pollRunSummaryAndUi(convoId, targetId, generation) {
    if (this.mode !== 'host' || this._cancelled(generation)) return;
    const summary = await Promise.resolve(this._readRunSummary(convoId)).catch(() => null);
    if (this._cancelled(generation)) return;

    const uiState = await Promise.resolve(this._readCdpUiState(targetId)).catch(() => null);
    if (this._cancelled(generation)) return;

    const now = this._now();
    const prev = this._runSummaryByConvo.get(convoId) || { sawActiveInSession: false, lastStatus: null, lastKilled: false };
    const transcriptPhase = this.currentState.phase;
    if (['running', 'generating', 'tool_running', 'waiting_user'].includes(transcriptPhase)) {
      prev.sawActiveInSession = true;
    }

    if (summary) {
      const isRunning = summary.status === 'CASCADE_RUN_STATUS_RUNNING' || summary.notFullyIdle;
      const isWaitingStatus = typeof summary.status === 'string' && /WAIT|APPROVAL|USER/i.test(summary.status);
      const isIdle = summary.status === 'CASCADE_RUN_STATUS_IDLE' && !summary.notFullyIdle;

      if (isRunning) {
        prev.sawActiveInSession = true;
        if (this.currentState.phase === 'unknown') {
          this.currentState = taskStateReducer(this.currentState, {
            phase: 'running',
            taskId: this.currentState.taskId || `${convoId}:run`,
            conversationId: convoId
          }, now);
          this.currentState.unavailableReason = null;
        }
      }

      if (summary.killed && (!prev.lastKilled || prev.sawActiveInSession)) {
        const transId = `run-killed-${summary.stepCount ?? 'x'}-${summary.lastModifiedTime ?? ''}`;
        this.currentState = taskStateReducer(this.currentState, {
          phase: 'cancelled',
          taskId: this.currentState.taskId || `${convoId}:run`,
          conversationId: convoId
        }, now);
        this.currentState.unavailableReason = null;
        this._taskNotifyMeta = {
          sourceId: 'antigravity-run-summary',
          confidence: 'verified',
          transitionId: transId,
          sourceCapabilities: { supportsTaskCompleted: true, supportsTaskFailed: true, supportsWaitingUser: true }
        };
        prev.sawActiveInSession = false;
      } else if (uiState?.needsUserAction || isWaitingStatus) {
        if (!TERMINAL_PHASES.has(this.currentState.phase)) {
          this.currentState = taskStateReducer(this.currentState, {
            phase: 'waiting_user',
            taskId: this.currentState.taskId || `${convoId}:run`,
            conversationId: convoId
          }, now);
          this.currentState.unavailableReason = null;
          this._taskNotifyMeta = {
            sourceId: uiState?.needsUserAction ? 'antigravity-cdp-ui' : 'antigravity-run-summary',
            confidence: 'verified',
            transitionId: `waiting-${this.currentState.taskId || convoId}-${summary.stepCount ?? ''}`,
            sourceCapabilities: { supportsTaskCompleted: true, supportsTaskFailed: true, supportsWaitingUser: true }
          };
        }
      } else if (isIdle && prev.sawActiveInSession && !summary.killed) {
        const transId = `run-completed-${summary.stepCount ?? 'x'}-${summary.lastModifiedTime ?? ''}`;
        this.currentState = taskStateReducer(this.currentState, {
          phase: 'completed',
          taskId: this.currentState.taskId || `${convoId}:run`,
          conversationId: convoId
        }, now);
        this.currentState.unavailableReason = null;
        this._taskNotifyMeta = {
          sourceId: 'antigravity-run-summary',
          confidence: 'verified',
          transitionId: transId,
          sourceCapabilities: { supportsTaskCompleted: true, supportsTaskFailed: true, supportsWaitingUser: true }
        };
        prev.sawActiveInSession = false;
      }

      // On launch an already-idle task has no observed running transition.
      // Its numeric record is still useful; keep its completion unverified.
      const latest = this._latestTranscriptTurn;
      const last = latest?.events.at(-1);
      if (isIdle && !summary.killed && last?.type === 'PLANNER_RESPONSE' && last.status === 'DONE' &&
          Number.isInteger(last.step_index) && summary.stepCount >= last.step_index + 1 &&
          Date.parse(summary.lastModifiedTime) >= Date.parse(last.created_at)) {
        const verified = TERMINAL_PHASES.has(this.currentState.phase) && this._taskNotifyMeta.confidence === 'verified';
        await this._archiveTurn(latest, convoId, generation, verified ? this.currentState.phase : null);
        if (this._cancelled(generation)) return;
      }
      prev.lastStatus = summary.status;
      prev.lastKilled = !!summary.killed;
      this._runSummaryByConvo.set(convoId, prev);
      return;
    }

    // 无 summary DB 但 CDP 检测到明确等待用户确认按钮
    if (uiState?.needsUserAction && !TERMINAL_PHASES.has(this.currentState.phase)) {
      this.currentState = taskStateReducer(this.currentState, {
        phase: 'waiting_user',
        taskId: this.currentState.taskId || `${convoId}:run`,
        conversationId: convoId
      }, now);
      this.currentState.unavailableReason = null;
      this._taskNotifyMeta = {
        sourceId: 'antigravity-cdp-ui',
        confidence: 'verified',
        transitionId: `waiting-${this.currentState.taskId || convoId}`,
        sourceCapabilities: { supportsTaskCompleted: false, supportsTaskFailed: true, supportsWaitingUser: true }
      };
    }
    this._runSummaryByConvo.set(convoId, prev);
  }
}

module.exports = { TelemetryManager };
