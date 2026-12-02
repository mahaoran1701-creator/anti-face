// Shared by the UI and numerical tests. Unknown categories stay unknown.
const count = value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
const rate = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
function normalizeUsage(metrics = {}) {
  const input = count(metrics.inputTokens);
  const cached = count(metrics.cachedInputTokens);
  const output = count(metrics.totalOutput ?? metrics.outputTokens);
  const reasoning = count(metrics.reasoningTokens);
  const totalInput = input !== null && cached !== null ? count(input + cached) : null;
  const total = totalInput !== null && output !== null ? count(totalInput + output) : null;
  const invalidReasoning = reasoning !== null && output !== null && reasoning > output;
  return { input, cached, output, reasoning, totalInput, total,
    visible: output !== null && reasoning !== null && !invalidReasoning ? output - reasoning : null,
    cachePercent: totalInput > 0 ? cached / totalInput * 100 : null,
    reasoningPercent: output > 0 && reasoning !== null && !invalidReasoning ? reasoning / output * 100 : null,
    invalidReasoning };
}
function estimateCost(metrics, prices = {}) {
  const usage = normalizeUsage(metrics);
  const costs = {};
  const missing = [];
  for (const category of ['input', 'cached', 'output']) {
    const tokens = usage[category], price = rate(prices[category]);
    costs[category] = tokens === 0 ? 0 : tokens === null || price === null ? null : rate(tokens / 1e6 * price);
    if (costs[category] === null) missing.push(category);
  }
  const known = Object.values(costs).filter(value => value !== null);
  const subtotal = known.length ? rate(known.reduce((sum, value) => sum + value, 0)) : null;
  const total = missing.length ? null : subtotal;
  const inputRate = rate(prices.input), cacheRate = rate(prices.cached);
  const savingValue = usage.cached === 0 ? 0 : usage.cached !== null && inputRate !== null && cacheRate !== null
    ? usage.cached / 1e6 * (inputRate - cacheRate) : null;
  const savings = savingValue !== null && Number.isFinite(savingValue) ? savingValue : null;
  const withoutCache = total !== null && savings !== null ? rate(total + savings) : null;
  return { costs, subtotal, total, missing, savings, withoutCache,
    savingsPercent: withoutCache > 0 && savings !== null ? savings / withoutCache * 100 : null };
}
function isPresetExpired(preset, date = new Date()) {
  // A short-lived promotion is unusable after its published date, not silently frozen forever.
  return !!preset.validThrough && date.getTime() > Date.parse(preset.validThrough + 'T23:59:59.999+08:00');
}
function recordSample(previous, sample, limit = 60) {
  if (!sample || !Number.isFinite(sample.time) || count(sample.output) === null) return previous;
  const last = previous.at(-1);
  if (last && sample.scope !== last.scope) return [sample];
  if (last && (sample.time < last.time || sample.output < last.output)) return [sample];
  if (last && sample.time === last.time) return previous; // repeated polling is not additional usage
  return [...previous, sample].slice(-Math.max(2, limit));
}
function sampleSummary(samples) {
  const intervals = [];
  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1], b = samples[i];
    const seconds = (b.time - a.time) / 1000, delta = b.output - a.output;
    if (a.scope === b.scope && seconds > 0 && delta >= 0) intervals.push({ time: b.time, speed: delta / seconds, delta, seconds });
  }
  const delta = intervals.reduce((sum, item) => sum + item.delta, 0);
  const seconds = intervals.reduce((sum, item) => sum + item.seconds, 0);
  return { intervals, delta: intervals.length ? delta : null,
    average: seconds > 0 ? delta / seconds : null,
    peak: intervals.length ? Math.max(...intervals.map(item => item.speed)) : null };
}
module.exports = { normalizeUsage, estimateCost, isPresetExpired, recordSample, sampleSummary };
