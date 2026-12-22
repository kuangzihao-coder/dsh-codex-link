import { describe, expect, it } from 'vitest'
import { parseThreadTokenUsage, StepUsageTracker } from '../src/domain/usage.ts'

const sample = (totalTokens: number, inputTokens: number, cachedInputTokens: number, outputTokens: number) =>
  parseThreadTokenUsage({
    tokenUsage: {
      total: { totalTokens },
      last: { totalTokens: inputTokens + outputTokens, inputTokens, cachedInputTokens, outputTokens },
      modelContextWindow: 258400,
    },
  })!

describe('DSH pressure from Codex request usage', () => {
  it('keeps the final request separate from multiple samples and the lifetime thread total', () => {
    const tracker = new StepUsageTracker()
    tracker.observe(sample(3822739, 106554, 106109, 308))
    tracker.observe(sample(3929854, 106927, 106551, 188))
    const usage = tracker.consumeSample()
    expect(usage).toEqual({ inputTokens: 376, cacheReadTokens: 106551, outputTokens: 188, totalTokens: 107115 })
    expect(tracker.threadTotalTokens).toBe(3929854)
    expect(tracker.latestSnapshot?.totalTokens).toBe(107115)
    expect(tracker.latestSnapshot?.contextWindow).toBe(258400)
    expect(tracker.consumeSample()).toBeNull()
    tracker.observe(sample(3929854, 106927, 106551, 188))
    expect(tracker.consumeSample()).toBeNull()
  })

  it('does not infer occupancy from a missing or empty last sample', () => {
    const tracker = new StepUsageTracker()
    for (const last of [undefined, null, {}, { totalTokens: 0 }]) {
      tracker.observe(parseThreadTokenUsage({ total: { totalTokens: 3715877 }, last })!)
      expect(tracker.threadTotalTokens).toBe(3715877)
      expect(tracker.latestSnapshot).toBeNull()
      expect(tracker.consumeSample()).toBeNull()
    }
  })

  it('accepts a last-only sample without inventing a thread total', () => {
    const tracker = new StepUsageTracker()
    tracker.observe(parseThreadTokenUsage({ token_usage: { last: {
      input_tokens: 300, cached_input_tokens: 200, cache_write_input_tokens: 20, output_tokens: 10,
    }, model_context_window: 828400 } })!)
    expect(tracker.consumeSample()).toEqual({
      inputTokens: 80, cacheReadTokens: 200, cacheWriteTokens: 20, outputTokens: 10, totalTokens: 310,
    })
    expect(tracker.threadTotalTokens).toBeNull()
    expect(tracker.latestContextWindow).toBe(828400)
  })

  it('drops unconsumed work on interruption and starts clean after a reset', () => {
    const tracker = new StepUsageTracker()
    tracker.observe(sample(3715877, 106112, 105620, 406))
    tracker.beginTurn()
    expect(tracker.consumeSample()).toBeNull()
    tracker.observe(sample(201, 200, 0, 1))
    expect(tracker.consumeSample()?.totalTokens).toBe(201)
    tracker.reset()
    expect(tracker.latestSnapshot).toBeNull()
    expect(tracker.threadTotalTokens).toBeNull()
    tracker.observe(sample(201, 200, 0, 1))
    expect(tracker.consumeSample()?.totalTokens).toBe(201)
  })
})
