export interface UsageInput { inputTokens?: number | null; cachedInputTokens?: number | null; outputTokens?: number | null; totalOutput?: number | null; reasoningTokens?: number | null }
export interface Prices { input: number | null; cached: number | null; output: number | null }
export interface Sample { scope: string; time: number; output: number }
export function normalizeUsage(metrics: UsageInput): { input: number | null; cached: number | null; output: number | null; reasoning: number | null; totalInput: number | null; total: number | null; visible: number | null; cachePercent: number | null; reasoningPercent: number | null; invalidReasoning: boolean };
export function estimateCost(metrics: UsageInput, prices: Prices): { costs: Prices; subtotal: number | null; total: number | null; missing: string[]; savings: number | null; withoutCache: number | null; savingsPercent: number | null };
export function isPresetExpired(preset: { validThrough?: string }, date?: Date): boolean;
export function recordSample(previous: Sample[], sample: Sample, limit?: number): Sample[];
export function sampleSummary(samples: Sample[]): { intervals: { time: number; speed: number; delta: number; seconds: number }[]; delta: number | null; average: number | null; peak: number | null };
