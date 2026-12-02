/**
 * Anti Face - 本地用量增量账本与观测存储 (UsageLedger)
 *
 * 原则：
 * - 严格受 historyStorage.enabled 控制，绝不在未开启时写入磁盘，绝不擅自开启。
 * - 只保存脱敏后的数字指标、时间桶、模型/项目别名与会话 ID，绝不读取或保存聊天正文、Prompt、路径或凭据。
 * - 读取水位、计算增量、落盘写入与提交水位全部在同一串行队列内完成，并发调用不重复计数。
 * - 拒绝乱序旧快照 (sourceMtime < watermark.mtime)；落盘失败不提交内存水位。
 * - 跨日/跨小时增量缺少细分依据时不整包归入最后时间桶，显式标为 cross_day_unsplit / same_day_multi_hour。
 * - 缺失 Token 字段保持 null，绝不补 0。
 */

const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const crypto = require('node:crypto');
const {
  parseTimestampMs,
  toTaipeiDateKey,
  toTaipeiHour
} = require('../core/usage-analytics.cjs');

const LEDGER_SCHEMA_VERSION = 2;

function deriveTaskCategoryFromTools(toolNamesOrCounts) {
  let names = [];
  if (Array.isArray(toolNamesOrCounts)) {
    names = toolNamesOrCounts.map(t => String(t || '').toLowerCase()).filter(Boolean);
  } else if (toolNamesOrCounts && typeof toolNamesOrCounts === 'object') {
    names = Object.keys(toolNamesOrCounts).map(k => k.toLowerCase());
  }
  if (names.length === 0) return '对话问答';
  const hasEditOrCmd = names.some(n =>
    /(write|edit|replace|command|bash|powershell|terminal|create|delete|patch|run_)/.test(n)
  );
  if (hasEditOrCmd) return '代码与命令执行';
  const hasSearchOrRead = names.some(n =>
    /(read|search|grep|find|list|web|fetch|browse|view|inspect)/.test(n)
  );
  if (hasSearchOrRead) return '检索与阅读';
  return '工具协作';
}

function nonNegInt(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : null;
}

// Read-time correction for older ledgers that counted a recovered cumulative
// field in full. Original records stay on disk; only differences proved by
// their persisted source watermarks are corrected for analytics.
function repairRecoveredDeltas(entries) {
  const sessions = new Map();
  const fields = [
    ['inputTokens', 'watermarkInput'], ['cachedInputTokens', 'watermarkCached'],
    ['outputTokens', 'watermarkOutput'], ['reasoningTokens', 'watermarkReasoning']
  ];
  return entries.map(original => {
    if (!original.convoId || original.kind === 'observation') return original;
    if (original.kind === 'baseline' || original.kind === 'rebase') sessions.set(original.convoId, {});
    const known = sessions.get(original.convoId) || {};
    const time = original.sourceMtime != null ? Math.round(original.sourceMtime * 1000) : parseTimestampMs(original.occurredAt);
    let entry = original;
    if (entry.kind === 'increment') {
      for (const [field, watermark] of fields) {
        const cumulative = nonNegInt(entry[watermark]), previous = known[field]?.value;
        if (cumulative == null || previous == null || cumulative < previous || entry[field] == null) continue;
        const expected = cumulative - previous;
        // Thinking can be reported late for an existing output; it is not new usage.
        if (field === 'reasoningTokens' || expected === entry[field]) continue;
        if (entry === original) entry = { ...original };
        entry[field] = expected;
      }
      if (entry !== original) {
        entry.totalTokens = (entry.inputTokens ?? 0) + (entry.cachedInputTokens ?? 0) + (entry.outputTokens ?? 0);
        entry.accountingRepair = 'source-watermark-delta-v1';
        const starts = fields.slice(0, 3).filter(([field]) => entry[field] > 0).map(([field]) => known[field]?.time ?? null);
        if (starts.length && starts.every(value => value != null) && time != null) {
          const first = Math.min(...starts), firstDay = toTaipeiDateKey(first), lastDay = toTaipeiDateKey(time);
          entry.spanStartAt = new Date(first).toISOString();
          entry.spanEndAt = new Date(time).toISOString();
          entry.spanStartDay = firstDay;
          entry.spanEndDay = lastDay;
          entry.attribution = firstDay !== lastDay ? 'cross_day_unsplit'
            : toTaipeiHour(first) !== toTaipeiHour(time) ? 'same_day_multi_hour' : 'exact_hour';
          entry.dayKey = firstDay === lastDay ? lastDay : null;
          entry.hour = entry.attribution === 'exact_hour' ? toTaipeiHour(time) : null;
        }
      }
    }
    for (const [field, watermark] of fields) {
      const value = nonNegInt(original[watermark] !== undefined ? original[watermark]
        : original.kind === 'baseline' ? original[field] : null);
      if (value != null) known[field] = { value, time };
    }
    sessions.set(original.convoId, known);
    return entry;
  });
}

class UsageLedger {
  constructor(baseDir, options = {}) {
    this.baseDir = baseDir;
    this.ledgerFile = path.join(this.baseDir, 'usage_ledger.jsonl');
    this.anomalyFile = path.join(this.baseDir, 'usage_anomalies.jsonl');
    this.corruptLogFile = path.join(this.baseDir, 'corrupt_ledger.log');
    this.enabled = !!options.enabled;
    this.retentionDays = options.retentionDays || 30;
    this.maxEntries = options.maxEntries || 100000;
    this.maxAnomalies = options.maxAnomalies || 1000;
    this.writeQueue = Promise.resolve();
    this._loaded = false;
    this._watermarks = new Map();
    this._dedupeKeys = new Set();
    this._observedHours = new Set();
    this._corruptFingerprints = null;
  }

  async init() {
    await fs.mkdir(this.baseDir, { recursive: true });
  }

  setEnabled(enabled) {
    this.enabled = !!enabled;
  }

  setRetentionDays(days) {
    if ([7, 30, 90].includes(days)) {
      this.retentionDays = days;
    }
  }

  _enqueue(task) {
    const run = this.writeQueue.then(() => task(), () => task());
    this.writeQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  async waitForWrites() {
    await this.writeQueue;
  }

  async _fingerprintSet() {
    if (this._corruptFingerprints) return this._corruptFingerprints;
    const set = new Set();
    if (fsSync.existsSync(this.corruptLogFile)) {
      const text = await fs.readFile(this.corruptLogFile, 'utf8');
      for (const line of text.split('\n')) {
        const mark = 'Corrupted: ';
        const idx = line.indexOf(mark);
        if (idx >= 0) set.add(crypto.createHash('sha256').update(line.slice(idx + mark.length)).digest('hex'));
      }
    }
    this._corruptFingerprints = set;
    return set;
  }

  async _readJsonlFile(filePath) {
    if (!fsSync.existsSync(filePath)) {
      return { entries: [], corruptCount: 0 };
    }
    const entries = [];
    let corruptCount = 0;
    const corruptLines = [];
    const stream = fsSync.createReadStream(filePath, { encoding: 'utf8' });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    for await (const line of rl) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const obj = JSON.parse(trimmed);
        if (obj && typeof obj === 'object' && obj.kind) {
          entries.push(obj);
        } else {
          corruptCount++;
          corruptLines.push(trimmed);
        }
      } catch {
        corruptCount++;
        corruptLines.push(trimmed);
      }
    }
    if (corruptLines.length > 0) {
      try {
        await this.init();
        const seen = await this._fingerprintSet();
        const fresh = [];
        for (const line of corruptLines) {
          const hash = crypto.createHash('sha256').update(line).digest('hex');
          if (!seen.has(hash)) {
            seen.add(hash);
            fresh.push(line);
          }
        }
        if (fresh.length > 0) {
          await fs.appendFile(
            this.corruptLogFile,
            fresh.map(l => `[${new Date().toISOString()}] Corrupted: ${l}`).join('\n') + '\n',
            'utf8'
          );
        }
      } catch { /* ignore quarantine failure */ }
    }
    return { entries, corruptCount };
  }

  _applyWatermarkFromEntry(entry) {
    if (!entry) return;
    if (entry.dedupeKey) this._dedupeKeys.add(entry.dedupeKey);
    if (entry.kind === 'observation' && entry.usageEvidence !== 'zero_delta') return;
    if (entry.kind === 'observation' && entry.dayKey && Number.isInteger(entry.hour)) {
      this._rememberObservedHour(`${entry.dayKey}|${entry.hour}|${entry.convoId || 'none'}`);
    }
    if (!entry.convoId) return;
    const obsMs = entry.sourceMtime != null
      ? Math.round(entry.sourceMtime * 1000)
      : parseTimestampMs(entry.occurredAt);
    // Current raw values can be missing; the last valid value/time of each
    // category survives gaps and is reconstructed from the ledger on restart.
    const knownValues = (values, previous = {}) => Object.fromEntries(
      Object.entries(values).map(([key, value]) => [key, value != null
        ? { value, atMs: obsMs }
        : (previous[key] || { value: null, atMs: null })])
    );
    if (entry.kind === 'baseline' || entry.kind === 'rebase') {
      const rawInput = entry.watermarkInput !== undefined ? nonNegInt(entry.watermarkInput) : nonNegInt(entry.inputTokens);
      const rawCached = entry.watermarkCached !== undefined ? nonNegInt(entry.watermarkCached) : nonNegInt(entry.cachedInputTokens);
      const rawOutput = entry.watermarkOutput !== undefined ? nonNegInt(entry.watermarkOutput) : nonNegInt(entry.outputTokens);
      const rawReasoning = entry.watermarkReasoning !== undefined ? nonNegInt(entry.watermarkReasoning) : nonNegInt(entry.reasoningTokens);
      this._watermarks.set(entry.convoId, {
        rawInput,
        rawCached,
        rawOutput,
        rawReasoning,
        known: knownValues({ input: rawInput, cached: rawCached, output: rawOutput, reasoning: rawReasoning }),
        inputTokens: rawInput ?? 0,
        cachedInputTokens: rawCached ?? 0,
        outputTokens: rawOutput ?? 0,
        reasoningTokens: rawReasoning ?? 0,
        totalTokens: nonNegInt(entry.watermarkTotal ?? entry.totalTokens) ?? 0,
        turnCount: nonNegInt(entry.watermarkTurns ?? entry.turnCount) ?? 0,
        mtime: entry.sourceMtime ?? null,
        lastObsMs: obsMs
      });
    } else if (entry.kind === 'increment' || entry.kind === 'observation') {
      const prev = this._watermarks.get(entry.convoId) || {
        rawInput: null, rawCached: null, rawOutput: null, rawReasoning: null,
        inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0, turnCount: 0, mtime: null, lastObsMs: null
      };
      const rawInput = entry.watermarkInput !== undefined
        ? nonNegInt(entry.watermarkInput)
        : (nonNegInt(entry.inputTokens) != null ? prev.inputTokens + nonNegInt(entry.inputTokens) : prev.rawInput);
      const rawCached = entry.watermarkCached !== undefined
        ? nonNegInt(entry.watermarkCached)
        : (nonNegInt(entry.cachedInputTokens) != null ? prev.cachedInputTokens + nonNegInt(entry.cachedInputTokens) : prev.rawCached);
      const rawOutput = entry.watermarkOutput !== undefined
        ? nonNegInt(entry.watermarkOutput)
        : (nonNegInt(entry.outputTokens) != null ? prev.outputTokens + nonNegInt(entry.outputTokens) : prev.rawOutput);
      const rawReasoning = entry.watermarkReasoning !== undefined
        ? nonNegInt(entry.watermarkReasoning)
        : (nonNegInt(entry.reasoningTokens) != null ? prev.reasoningTokens + nonNegInt(entry.reasoningTokens) : prev.rawReasoning);

      this._watermarks.set(entry.convoId, {
        rawInput,
        rawCached,
        rawOutput,
        rawReasoning,
        known: knownValues({ input: rawInput, cached: rawCached, output: rawOutput, reasoning: rawReasoning }, prev.known),
        inputTokens: rawInput ?? prev.inputTokens,
        cachedInputTokens: rawCached ?? prev.cachedInputTokens,
        outputTokens: rawOutput ?? prev.outputTokens,
        reasoningTokens: rawReasoning ?? prev.reasoningTokens,
        totalTokens: nonNegInt(entry.watermarkTotal) ?? (prev.totalTokens + (nonNegInt(entry.totalTokens) ?? 0)),
        turnCount: nonNegInt(entry.watermarkTurns) ?? (prev.turnCount + (nonNegInt(entry.turnDelta) ?? 0)),
        mtime: entry.sourceMtime ?? prev.mtime,
        lastObsMs: obsMs ?? prev.lastObsMs
      });
    }
  }

  _rememberObservedHour(key) {
    if (this._observedHours.size >= 2000) {
      const first = this._observedHours.values().next().value;
      if (first) this._observedHours.delete(first);
    }
    this._observedHours.add(key);
  }

  async _ensureLoaded() {
    if (this._loaded) return;
    const { entries } = await this._readJsonlFile(this.ledgerFile);
    this._watermarks.clear();
    this._dedupeKeys.clear();
    this._observedHours.clear();
    for (const entry of entries) {
      this._applyWatermarkFromEntry(entry);
    }
    this._loaded = true;
  }

  async loadAll() {
    await this.waitForWrites();
    const { entries, corruptCount } = await this._readJsonlFile(this.ledgerFile);
    const ledgerEntries = [];
    const observations = [];
    for (const e of repairRecoveredDeltas(entries)) {
      if (e.kind === 'observation') observations.push(e);
      else ledgerEntries.push(e);
    }
    return { ledgerEntries, observations, corruptCount };
  }

  async loadAnomalies() {
    await this.waitForWrites();
    if (!fsSync.existsSync(this.anomalyFile)) return [];
    const { entries } = await this._readJsonlFile(this.anomalyFile);
    return entries.filter(e => e.kind === 'anomaly');
  }

  async _enforceMaxEntries() {
    if (!fsSync.existsSync(this.ledgerFile)) return;
    const { entries } = await this._readJsonlFile(this.ledgerFile);
    if (entries.length <= this.maxEntries) return;
    const trimmed = entries.slice(entries.length - this.maxEntries);
    await this._atomicReplace(this.ledgerFile, trimmed);
  }

  async _atomicReplace(targetFile, items) {
    const base = path.basename(targetFile, '.jsonl');
    const tempFile = path.join(this.baseDir, `${base}_tmp_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.jsonl`);
    const content = items.map(r => JSON.stringify(r)).join('\n') + (items.length > 0 ? '\n' : '');
    try {
      await fs.writeFile(tempFile, content, 'utf8');
      const file = await fs.open(tempFile, 'r+');
      try { await file.sync(); } finally { await file.close(); }
      await fs.rename(tempFile, targetFile);
    } finally {
      await fs.rm(tempFile, { force: true }).catch(() => {});
    }
  }

  /**
   * 同步 antigravity_stats_cache.json 会话统计至本地增量账本
   * 全部读取水位 -> 计算差额 -> 落盘 -> 提交水位操作均在串行队列内原子化执行
   */
  async syncStatsCache(statsData, options = {}) {
    if (!this.enabled || !statsData?.sessions || typeof statsData.sessions !== 'object') return [];
    const nowMs = options.nowMs ?? Date.now();
    const source = options.source === 'antigravity_transcript' ? options.source : 'antigravity_stats_cache';

    return this._enqueue(async () => {
      await this.init();
      await this._ensureLoaded();

      const toAppend = [];
      for (const [keyId, session] of Object.entries(statsData.sessions)) {
        if (!session || typeof session !== 'object') continue;
        const convoId = session.convo_id || keyId;
        const inp = nonNegInt(session.input_tokens);
        const cac = nonNegInt(session.cached_tokens);
        const out = nonNegInt(session.output_tokens);
        const reas = nonNegInt(session.thinking_tokens);
        if (inp == null && cac == null && out == null) continue;

        const normInp = inp ?? 0;
        const normCac = cac ?? 0;
        const normOut = out ?? 0;
        const currTotal = normInp + normCac + normOut;
        const currTurns = nonNegInt(session.turn_count);
        const mtimeSec = typeof session.mtime === 'number' && Number.isFinite(session.mtime) ? session.mtime : null;
        const endMs = mtimeSec != null ? Math.round(mtimeSec * 1000) : null;
        const startMs = parseTimestampMs(session.created_at) ?? (session.date ? parseTimestampMs(session.date) : null);
        const model = session.model || 'unknown';
        const project = session.project || '未知项目';
        const taskCategory = deriveTaskCategoryFromTools(session.tool_counts);
        const durationSec = typeof session.duration_sec === 'number' && Number.isFinite(session.duration_sec) && session.duration_sec >= 0
          ? session.duration_sec
          : null;

        const wm = this._watermarks.get(convoId);
        if (!wm) {
          const startDay = startMs != null ? toTaipeiDateKey(startMs) : (session.date || null);
          const endDay = endMs != null ? toTaipeiDateKey(endMs) : startDay;
          const sameDay = !!(startDay && endDay && startDay === endDay);

          let attribution = 'cross_day_unsplit';
          let dayKey = null;
          let hour = null;
          if (sameDay) {
            const startHour = startMs != null ? toTaipeiHour(startMs) : null;
            const endHour = endMs != null ? toTaipeiHour(endMs) : null;
            if (startHour != null && endHour != null && startHour === endHour) {
              attribution = 'exact_hour';
              hour = startHour;
            } else {
              attribution = 'same_day_multi_hour';
            }
            dayKey = startDay;
          }

          const refMs = endMs ?? startMs ?? nowMs;
          const dedupeKey = `baseline|${convoId}|${currTotal}|${mtimeSec ?? 'no-mtime'}`;
          if (this._dedupeKeys.has(dedupeKey)) continue;

          toAppend.push({
            schemaVersion: LEDGER_SCHEMA_VERSION,
            kind: 'baseline',
            convoId,
            occurredAt: new Date(refMs).toISOString(),
            dayKey,
            hour,
            spanStartDay: startDay,
            spanEndDay: endDay,
            attribution,
            model,
            project,
            inputTokens: inp,
            cachedInputTokens: cac,
            outputTokens: out,
            reasoningTokens: reas,
            totalTokens: currTotal,
            turnCount: currTurns,
            durationSec,
            taskCategory,
            watermarkInput: inp,
            watermarkCached: cac,
            watermarkOutput: out,
            watermarkReasoning: reas,
            watermarkTotal: currTotal,
            watermarkTurns: currTurns ?? 0,
            sourceMtime: mtimeSec,
            source,
            provenance: 'real',
            dedupeKey
          });
          continue;
        }

        // 乱序旧快照直接忽略，防止重复增量或误判回退
        if (wm.mtime != null && mtimeSec != null && mtimeSec < wm.mtime) {
          continue;
        }

        // 已有水位：检测无变化
        if (
          inp === wm.rawInput &&
          cac === wm.rawCached &&
          out === wm.rawOutput &&
          reas === wm.rawReasoning
        ) {
          // Only fresh, unchanged, complete counters prove a zero increment.
          // A reachable window or an unchanged file alone provides no such evidence.
          if (inp != null && cac != null && out != null && endMs != null &&
              wm.lastObsMs != null && endMs > wm.lastObsMs) {
            const dayKey = toTaipeiDateKey(endMs), hour = toTaipeiHour(endMs);
            const dedupeKey = `zero|${dayKey}|${hour}|${convoId}`;
            if (!this._dedupeKeys.has(dedupeKey)) toAppend.push({
              schemaVersion: LEDGER_SCHEMA_VERSION, kind: 'observation', usageEvidence: 'zero_delta',
              convoId, model, project, occurredAt: new Date(endMs).toISOString(), dayKey, hour,
              spanStartAt: new Date(wm.lastObsMs).toISOString(), spanEndAt: new Date(endMs).toISOString(),
              attribution: 'exact_hour', source, provenance: 'real', dedupeKey,
              sourceMtime: mtimeSec, watermarkInput: inp, watermarkCached: cac, watermarkOutput: out,
              watermarkReasoning: reas, watermarkTotal: currTotal, watermarkTurns: currTurns ?? wm.turnCount
            });
          }
          continue;
        }

        // 计数器回退保护（仅当数值较已观测值减少时）
        if (
          (inp != null && wm.known.input.value != null && inp < wm.known.input.value) ||
          (cac != null && wm.known.cached.value != null && cac < wm.known.cached.value) ||
          (out != null && wm.known.output.value != null && out < wm.known.output.value)
        ) {
          const obsMs = endMs ?? nowMs;
          const dedupeKey = `rebase|${convoId}|${wm.totalTokens}->${currTotal}|${mtimeSec ?? obsMs}`;
          if (this._dedupeKeys.has(dedupeKey)) continue;
          toAppend.push({
            schemaVersion: LEDGER_SCHEMA_VERSION,
            kind: 'rebase',
            convoId,
            occurredAt: new Date(obsMs).toISOString(),
            dayKey: toTaipeiDateKey(obsMs),
            hour: toTaipeiHour(obsMs),
            attribution: 'incremental',
            model,
            project,
            watermarkInput: inp,
            watermarkCached: cac,
            watermarkOutput: out,
            watermarkReasoning: reas,
            watermarkTotal: currTotal,
            watermarkTurns: currTurns ?? wm.turnCount,
            sourceMtime: mtimeSec,
            source,
            provenance: 'real',
            dedupeKey
          });
          continue;
        }

        const delta = (value, key) => value == null ? null : value - (wm.known[key].value ?? 0);
        const dInp = delta(inp, 'input');
        const dCac = delta(cac, 'cached');
        const dOut = delta(out, 'output');
        const dReas = reas == null ? null : Math.max(0, delta(reas, 'reasoning'));
        const dTotal = (dInp ?? 0) + (dCac ?? 0) + (dOut ?? 0);

        const obsMs = endMs ?? nowMs;
        const categoryStarts = [[dInp, 'input'], [dCac, 'cached'], [dOut, 'output']]
          .filter(([amount]) => amount > 0)
          .map(([, key]) => wm.known[key].atMs ?? startMs);
        const hasUnknownStart = categoryStarts.some(time => time == null);
        const prevMs = hasUnknownStart ? null : categoryStarts.length
          ? Math.min(...categoryStarts)
          : wm.lastObsMs;
        const prevDay = prevMs != null ? toTaipeiDateKey(prevMs) : null;
        const currDay = toTaipeiDateKey(obsMs);
        const prevHour = prevMs != null ? toTaipeiHour(prevMs) : null;
        const currHour = toTaipeiHour(obsMs);

        // 检查上次水位时间至本次时间是否跨午夜或跨小时
        let attribution;
        let dayKey = currDay;
        let hour = currHour;
        if (!prevDay || (currDay && prevDay !== currDay)) {
          attribution = 'cross_day_unsplit';
          dayKey = null;
          hour = null;
        } else if (prevHour != null && currHour != null && prevHour === currHour) {
          attribution = 'exact_hour';
        } else {
          attribution = 'same_day_multi_hour';
          hour = null;
        }

        const turnDelta = currTurns != null && currTurns >= wm.turnCount ? currTurns - wm.turnCount : null;
        const dedupeKey = `inc|${convoId}|${wm.totalTokens}->${currTotal}|${mtimeSec ?? obsMs}`;
        if (this._dedupeKeys.has(dedupeKey)) continue;

        toAppend.push({
          schemaVersion: LEDGER_SCHEMA_VERSION,
          kind: 'increment',
          convoId,
          occurredAt: new Date(obsMs).toISOString(),
          spanStartAt: prevMs != null ? new Date(prevMs).toISOString() : null,
          spanEndAt: new Date(obsMs).toISOString(),
          dayKey,
          hour,
          spanStartDay: prevDay,
          spanEndDay: currDay,
          spanStartHour: prevHour,
          spanEndHour: currHour,
          attribution,
          model,
          project,
          inputTokens: dInp,
          cachedInputTokens: dCac,
          outputTokens: dOut,
          reasoningTokens: dReas != null && dOut != null ? Math.min(dOut, dReas) : dReas,
          totalTokens: dTotal,
          turnDelta,
          durationSec,
          taskCategory,
          watermarkInput: inp,
          watermarkCached: cac,
          watermarkOutput: out,
          watermarkReasoning: reas,
          watermarkTotal: currTotal,
          watermarkTurns: currTurns ?? wm.turnCount,
          sourceMtime: mtimeSec,
          sourcePrevMtime: wm.mtime,
          source,
          provenance: 'real',
          dedupeKey
        });
      }

      if (toAppend.length === 0) return [];
      const payload = toAppend.map(e => JSON.stringify(e)).join('\n') + '\n';
      await fs.appendFile(this.ledgerFile, payload, 'utf8');
      // 仅在磁盘写入成功后才提交内存水位，落盘失败保持与磁盘一致
      for (const e of toAppend) {
        this._applyWatermarkFromEntry(e);
      }
      await this._enforceMaxEntries();
      return toAppend;
    });
  }

  async recordAnomalies(anomalies = []) {
    if (!this.enabled || !anomalies.length) return [];
    const realOnly = anomalies.filter(a => a && a.provenance === 'real');
    if (!realOnly.length) return [];
    return this._enqueue(async () => {
      await this.init();
      const existing = fsSync.existsSync(this.anomalyFile)
        ? (await this._readJsonlFile(this.anomalyFile)).entries
        : [];
      const seen = new Set(existing.map(e => e.dedupeKey).filter(Boolean));
      const fresh = [];
      for (const a of realOnly) {
        if (a.dedupeKey && seen.has(a.dedupeKey)) continue;
        if (a.dedupeKey) seen.add(a.dedupeKey);
        fresh.push({ schemaVersion: LEDGER_SCHEMA_VERSION, kind: 'anomaly', ...a });
      }
      if (!fresh.length) return [];
      const next = [...existing, ...fresh];
      if (next.length > this.maxAnomalies) {
        await this._atomicReplace(this.anomalyFile, next.slice(next.length - this.maxAnomalies));
      } else {
        await fs.appendFile(this.anomalyFile, fresh.map(e => JSON.stringify(e)).join('\n') + '\n', 'utf8');
      }
      return fresh;
    });
  }

  async cleanupRecords(scope = 'older_than_retention') {
    return this._enqueue(async () => {
      await this.init();
      const { entries } = await this._readJsonlFile(this.ledgerFile);
      const existingAnom = fsSync.existsSync(this.anomalyFile)
        ? (await this._readJsonlFile(this.anomalyFile)).entries
        : [];
      const now = Date.now();

      const keepPredicate = (item) => {
        if (scope === 'all') return false;
        const t = item.occurredAt ? Date.parse(item.occurredAt) : NaN;
        if (scope === 'older_than_retention') {
          const cutoff = now - this.retentionDays * 86400000;
          return !Number.isFinite(t) || t >= cutoff;
        }
        if (scope && scope.startDate && scope.endDate) {
          const start = new Date(scope.startDate).getTime();
          const end = new Date(scope.endDate).getTime();
          return !Number.isFinite(t) || t < start || t > end;
        }
        return true;
      };

      const retainedLedger = entries.filter(keepPredicate);
      const retainedAnomalies = existingAnom.filter(keepPredicate);

      if (fsSync.existsSync(this.ledgerFile)) {
        await this._atomicReplace(this.ledgerFile, retainedLedger);
      }
      if (fsSync.existsSync(this.anomalyFile)) {
        await this._atomicReplace(this.anomalyFile, retainedAnomalies);
      }
      this._loaded = false;
      this._watermarks.clear();
      this._dedupeKeys.clear();
      this._observedHours.clear();
      return {
        deletedCount: entries.length - retainedLedger.length,
        remainingCount: retainedLedger.length
      };
    });
  }
}

module.exports = {
  UsageLedger,
  LEDGER_SCHEMA_VERSION,
  deriveTaskCategoryFromTools
};
