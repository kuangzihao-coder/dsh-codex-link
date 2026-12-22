/**
 * Translates Codex app-server TokenUsageBreakdown into DSH disjoint TokenUsage.
 * DSH expects `inputTokens` to be uncached input ONLY, with `cacheReadTokens`
 * and `cacheWriteTokens` reported separately so billed input = sum of the three.
 * @module dsh-codex-link/domain/usage
 */

import type { TokenUsage } from '@deepseek-ai/dsh-llm'

export interface RawTokenBreakdown {
  readonly totalTokens: number
  readonly inputTokens: number
  readonly cachedInputTokens: number
  readonly cacheWriteInputTokens: number
  readonly outputTokens: number
  readonly reasoningOutputTokens: number
}

export interface RawThreadTokenUsage {
  readonly total: RawTokenBreakdown | null
  readonly last: RawTokenBreakdown | null
  readonly modelContextWindow: number | null
}

const ZERO_BREAKDOWN: RawTokenBreakdown = {
  totalTokens: 0,
  inputTokens: 0,
  cachedInputTokens: 0,
  cacheWriteInputTokens: 0,
  outputTokens: 0,
  reasoningOutputTokens: 0,
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : 0
}

export function parseTokenBreakdown(raw: unknown): RawTokenBreakdown {
  if (typeof raw !== 'object' || raw === null) return ZERO_BREAKDOWN
  const r = raw as Record<string, unknown>
  return {
    totalTokens: num(r.totalTokens ?? r.total_tokens)
      || num(r.inputTokens ?? r.input_tokens) + num(r.outputTokens ?? r.output_tokens),
    inputTokens: num(r.inputTokens ?? r.input_tokens),
    cachedInputTokens: num(r.cachedInputTokens ?? r.cached_input_tokens ?? r.cache_read_tokens),
    cacheWriteInputTokens: num(r.cacheWriteInputTokens ?? r.cache_write_input_tokens ?? r.cache_write_tokens),
    outputTokens: num(r.outputTokens ?? r.output_tokens),
    reasoningOutputTokens: num(r.reasoningOutputTokens ?? r.reasoning_output_tokens ?? r.reasoning_tokens),
  }
}

export function parseThreadTokenUsage(raw: unknown): RawThreadTokenUsage | null {
  if (typeof raw !== 'object' || raw === null) return null
  const obj = raw as Record<string, unknown>
  const nested = obj.tokenUsage ?? obj.token_usage
  const container = nested && typeof nested === 'object' ? nested as Record<string, unknown> : obj
  // Never substitute a thread total for an absent per-request measurement.
  const total = container.total ? parseTokenBreakdown(container.total) : null
  const last = container.last ? parseTokenBreakdown(container.last) : null
  if (!total && !last) return null
  const cw = container.modelContextWindow ?? container.model_context_window
  const modelContextWindow = typeof cw === 'number' && Number.isFinite(cw) && cw > 0 ? Math.trunc(cw) : null
  return { total, last, modelContextWindow }
}

export function toDshTokenUsage(b: RawTokenBreakdown): (TokenUsage & { totalTokens: number }) | null {
  const cacheRead = Math.min(b.inputTokens, b.cachedInputTokens)
  const cacheWrite = Math.min(b.inputTokens - cacheRead, b.cacheWriteInputTokens)
  // OpenAI / Codex `inputTokens` includes cached tokens; subtract them for DSH's disjoint contract.
  const uncachedInput = Math.max(0, b.inputTokens - cacheRead - cacheWrite)
  const output = b.outputTokens
  const reasoning = b.reasoningOutputTokens
  const computedTotal = uncachedInput + cacheRead + cacheWrite + output
  const total = b.totalTokens > 0 ? Math.max(b.totalTokens, computedTotal) : computedTotal
  if (total === 0 && uncachedInput === 0 && output === 0 && cacheRead === 0) return null

  const usage: TokenUsage & { totalTokens: number } = {
    inputTokens: uncachedInput,
    outputTokens: output,
    totalTokens: total,
  }
  if (cacheRead > 0) usage.cacheReadTokens = cacheRead
  if (cacheWrite > 0) usage.cacheWriteTokens = cacheWrite
  if (reasoning > 0) usage.reasoningTokens = reasoning
  return usage
}

/**
 * DSH uses one usage sample per settled step for both occupancy and accounting.
 * Only a single Codex request can anchor that step. A cumulative delta can
 * contain multiple calls and a resumed thread can replay its entire history.
 */
export class StepUsageTracker {
  private latest: RawThreadTokenUsage | null = null
  private pending: TokenUsage | null = null

  reset(): void {
    this.latest = null
    this.pending = null
  }

  beginTurn(): void {
    this.pending = null
  }

  observe(update: RawThreadTokenUsage): void {
    const previous = this.latest
    this.latest = update
    if (!update.last || !update.last.totalTokens) {
      this.pending = null
      return
    }
    // Repeated notifications with unchanged counters are not new requests.
    if (
      update.total?.totalTokens &&
      update.total.totalTokens === previous?.total?.totalTokens &&
      previous.last?.totalTokens === update.last.totalTokens
    ) return
    this.pending = toDshTokenUsage(update.last)
  }

  get latestContextWindow(): number | null {
    return this.latest?.modelContextWindow ?? null
  }

  get threadTotalTokens(): number | null {
    return this.latest?.total?.totalTokens ?? null
  }

  get latestSnapshot() {
    const usage = this.latest?.last && toDshTokenUsage(this.latest.last)
    if (!usage) return null
    return {
      inputTokens: usage.inputTokens,
      cacheReadTokens: usage.cacheReadTokens ?? 0,
      cacheWriteTokens: usage.cacheWriteTokens ?? 0,
      outputTokens: usage.outputTokens,
      reasoningTokens: usage.reasoningTokens ?? 0,
      totalTokens: usage.totalTokens,
      contextWindow: this.latestContextWindow,
    }
  }

  consumeSample(): TokenUsage | null {
    const sample = this.pending
    this.pending = null
    return sample
  }
}
