// Numeric projection only. Never persist transcript content or infer a model.
function summarizeTranscriptUsage(events, convoId) {
  const steps = events.filter(e => e.type === 'PLANNER_RESPONSE');
  if (!steps.length) return null;
  const sum = field => steps.every(e => typeof e[field] === 'number' && Number.isFinite(e[field]) && e[field] >= 0)
    ? steps.reduce((total, e) => total + Math.round(e[field]), 0) : null;
  const times = events.map(e => Date.parse(e.created_at));
  // Missing time evidence must not assign usage to the current clock time.
  if (times.some(t => !Number.isFinite(t))) return null;
  return {
    convo_id: convoId,
    created_at: new Date(times.reduce((a, b) => Math.min(a, b), Infinity)).toISOString(),
    // A new USER_INPUT is not evidence of a fresh zero-usage observation.
    mtime: steps.reduce((latest, e) => Math.max(latest, Date.parse(e.created_at)), -Infinity) / 1000,
    input_tokens: sum('input_tokens'), cached_tokens: sum('cache_read_tokens'),
    output_tokens: sum('output_tokens'), thinking_tokens: null,
    turn_count: null, duration_sec: null, model: null, project: null
  };
}
module.exports = { summarizeTranscriptUsage };
