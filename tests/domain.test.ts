import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { RequestMessage } from '@deepseek-ai/dsh-llm'
import { PROVIDER_ID } from '../src/common/constants.ts'
import { defaultRuntimeConfig, formatResetCountdown, maskEmail, mergeRuntimeConfig } from '../src/common/format.ts'
import { ConfigStore } from '../src/domain/config-store.ts'
import { buildHistoryExcerpt, extractPendingUserTurn, findLastCodexAnchor } from '../src/domain/handoff.ts'
import { parseModelListResponse, readContextWindowsFromCache } from '../src/domain/model-catalog.ts'
import { parseAccountResponse, parseRateLimitsSnapshot } from '../src/domain/quota.ts'
import { SessionStore } from '../src/domain/session-store.ts'
import { parseThreadTokenUsage, StepUsageTracker, toDshTokenUsage } from '../src/domain/usage.ts'
import { parseToolItem } from '../src/provider/tool-mirror.ts'

const tmpDirs: string[] = []
async function makeTmp(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), 'dsh-codex-link-test-'))
  tmpDirs.push(d)
  return d
}

afterEach(async () => {
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop()!
    await rm(d, { recursive: true, force: true })
  }
})

describe('common/format & ConfigStore', () => {
  it('masks email safely and formats reset countdowns', () => {
    expect(maskEmail('alice@example.com')).toBe('al***e@example.com')
    expect(maskEmail('ab@x.io')).toBe('a***@x.io')
    expect(maskEmail(null)).toBeNull()
    const now = Date.UTC(2026, 11, 14, 10, 0, 0)
    const inTwoHours = Math.floor((now + 2 * 3600_000) / 1000)
    expect(formatResetCountdown(inTwoHours, now)).toContain('2小时')
  })

  it('clamps and persists config overrides atomically', async () => {
    const dir = await makeTmp()
    const store = new ConfigStore(dir, { approvalPolicy: 'on-request' })
    await store.load()
    expect(store.config.approvalPolicy).toBe('on-request')

    const { config, changedKeys } = await store.update({
      sandboxMode: 'danger-full-access',
      selectedModels: ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.3-astra'],
      handoff: { maxTurns: 9999, maxChars: 100, trim: 'head' },
    })
    expect(changedKeys).toContain('sandboxMode')
    expect(config.selectedModels).toEqual(['gpt-6.3-astra', 'gpt-6.2-sol'])
    expect(config.handoff.maxTurns).toBe(500)
    expect(config.handoff.maxChars).toBe(256)
    expect(config.handoff.trim).toBe('head')

    // Reload from disk in a new store
    const reloaded = new ConfigStore(dir, { approvalPolicy: 'on-request' })
    await reloaded.load()
    expect(reloaded.config.sandboxMode).toBe('danger-full-access')
    expect(reloaded.config.handoff.maxTurns).toBe(500)
  })

  it('rejects invalid enum patches gracefully', () => {
    const next = mergeRuntimeConfig(defaultRuntimeConfig(), {
      approvalPolicy: 'invalid',
      sandboxMode: 'bogus',
      transportMode: 'unknown',
    })
    expect(next.approvalPolicy).toBe('never')
    expect(next.sandboxMode).toBe('workspace-write')
    expect(next.transportMode).toBe('app-server')
  })
})

describe('domain/quota', () => {
  it('parses ChatGPT account and 5h/weekly rate limits accurately', () => {
    const acc = parseAccountResponse(
      { account: { type: 'chatgpt', email: 'bob@openai.com', planType: 'plus', workspaceName: null } },
      '/tmp/.codex',
    )
    expect(acc.authenticated).toBe(true)
    expect(acc.planType).toBe('plus')
    expect(acc.emailMasked).toBe('bo***b@openai.com')

    const snap = parseRateLimitsSnapshot(
      {
        ordinaryUsageAllowed: true,
        rateLimitsByLimitId: {
          codex: {
            planType: 'plus',
            primary: { usedPercent: 35, windowDurationMins: 300, resetsAt: 1797280317 },
            secondary: { usedPercent: 80, windowDurationMins: 10080, resetsAt: 1797830111 },
            credits: { hasCredits: false, unlimited: false, balance: '0' },
          },
        },
      },
      'rpc',
    )
    expect(snap.fiveHours?.remainingPercent).toBe(65)
    expect(snap.weekly?.remainingPercent).toBe(20)
    expect(snap.rateLimitReached).toBe(false)
  })
})

describe('domain/usage', () => {
  it('subtracts cached input for DSH disjoint contract and emits non-overlapping step deltas', () => {
    const u = toDshTokenUsage({
      totalTokens: 1500,
      inputTokens: 1000,
      cachedInputTokens: 700,
      cacheWriteInputTokens: 0,
      outputTokens: 500,
      reasoningOutputTokens: 200,
    })
    expect(u).toEqual({
      inputTokens: 300,
      outputTokens: 500,
      totalTokens: 1500,
      cacheReadTokens: 700,
      reasoningTokens: 200,
    })

    const tracker = new StepUsageTracker()
    const parsed1 = parseThreadTokenUsage({
      tokenUsage: {
        total: { totalTokens: 1000, inputTokens: 800, cachedInputTokens: 500, cacheWriteInputTokens: 0, outputTokens: 200, reasoningOutputTokens: 50 },
        last: { totalTokens: 1000, inputTokens: 800, cachedInputTokens: 500, cacheWriteInputTokens: 0, outputTokens: 200, reasoningOutputTokens: 50 },
        modelContextWindow: 272000,
      },
    })!
    tracker.observe(parsed1)
    expect(tracker.latestContextWindow).toBe(272000)
    expect(tracker.consumeSample()).toEqual({
      inputTokens: 300,
      outputTokens: 200,
      totalTokens: 1000,
      cacheReadTokens: 500,
      reasoningTokens: 50,
    })
    // Consuming again with no new tokens yields null
    expect(tracker.consumeSample()).toBeNull()

    // Step 2 adds 400 more input (300 cached) and 100 output
    const parsed2 = parseThreadTokenUsage({
      tokenUsage: {
        total: { totalTokens: 1500, inputTokens: 1200, cachedInputTokens: 800, cacheWriteInputTokens: 0, outputTokens: 300, reasoningOutputTokens: 80 },
        last: { totalTokens: 500, inputTokens: 400, cachedInputTokens: 300, cacheWriteInputTokens: 0, outputTokens: 100, reasoningOutputTokens: 30 },
        modelContextWindow: 272000,
      },
    })!
    tracker.observe(parsed2)
    expect(tracker.consumeSample()).toEqual({
      inputTokens: 100,
      outputTokens: 100,
      totalTokens: 500,
      cacheReadTokens: 300,
      reasoningTokens: 30,
    })
  })
})

describe('domain/handoff & model-catalog & tool-mirror', () => {
  it('extracts bounded history excerpt skipping DSH system notices and anchors on codex-link replayState', () => {
    const messages = [
      { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'First question' }] },
      { id: 'n1', role: 'user', source: { kind: 'system-notice' }, content: [{ type: 'text', text: 'Time reminder' }] },
      {
        id: 'a1',
        role: 'assistant',
        source: { provider: PROVIDER_ID, replayState: { response: { threadId: 'thr_abc' } } },
        content: [{ type: 'text', text: 'Codex answer 1' }],
      },
      { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'DeepSeek question' }] },
      {
        id: 'a2',
        role: 'assistant',
        source: { provider: 'deepseek' },
        content: [{ type: 'text', text: 'DeepSeek answer' }],
      },
      { id: 'u3', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Back to Codex now' }] },
    ] as unknown as RequestMessage[]

    const anchor = findLastCodexAnchor(messages)
    expect(anchor).toEqual({ index: 2, threadId: 'thr_abc' })

    const turn = extractPendingUserTurn(messages, new Set(['u3']), new Set())
    expect(turn.text).toBe('Back to Codex now')
    expect(turn.firstTurnIndex).toBe(5)

    // Incremental history since anchor (index 3..5) should contain ONLY DeepSeek turn
    const inc = buildHistoryExcerpt(messages, anchor!.index + 1, turn.firstTurnIndex, defaultRuntimeConfig().handoff)
    expect(inc.turns).toBe(1)
    expect(inc.text).toContain('DeepSeek question')
    expect(inc.text).toContain('DeepSeek answer')
    expect(inc.text).not.toContain('First question')
    expect(inc.text).not.toContain('Time reminder')
  })

  it('merges models_cache.json context_window into model/list response', async () => {
    const dir = await makeTmp()
    await writeFile(
      join(dir, 'models_cache.json'),
      JSON.stringify({ models: [{ slug: 'gpt-6.2-sol', context_window: 500000 }] }),
      'utf8',
    )
    const cw = await readContextWindowsFromCache(dir)
    const list = parseModelListResponse(
      {
        data: [
          {
            id: 'gpt-6.2-sol',
            model: 'gpt-6.2-sol',
            displayName: 'GPT-6.2-Sol',
            description: 'Long context',
            isDefault: false,
            hidden: false,
            supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }],
            defaultReasoningEffort: 'medium',
            inputModalities: ['text', 'image'],
          },
        ],
      },
      cw,
    )
    expect(list[0]?.contextWindow).toBe(500000)
    expect(list[0]?.supportsImages).toBe(true)
    expect(list[0]?.efforts).toEqual(['low', 'high'])
  })

  it('classifies Codex ThreadItems into read/search/terminal/diff/mcp cards', () => {
    const readItem = parseToolItem({
      type: 'commandExecution',
      id: 'i1',
      command: 'cat src/index.ts',
      cwd: '/repo',
      status: 'completed',
      commandActions: [{ type: 'read', command: 'cat src/index.ts', name: 'index.ts', path: '/repo/src/index.ts' }],
      aggregatedOutput: 'export {}',
      exitCode: 0,
      durationMs: 12,
    })
    expect(readItem?.payload.kind).toBe('read')
    expect(readItem?.payload.path).toBe('/repo/src/index.ts')

    const diffItem = parseToolItem({
      type: 'fileChange',
      id: 'i2',
      status: 'completed',
      changes: [{ path: '/repo/a.ts', kind: 'update', diff: '@@ -1 +1 @@\n-old\n+new' }],
    })
    expect(diffItem?.payload.kind).toBe('diff')
    expect(diffItem?.diffs).toHaveLength(1)
  })

  it('persists session bindings cleanly across restarts', async () => {
    const dir = await makeTmp()
    const s1 = new SessionStore(dir)
    s1.set('ses-1', 'thr-99', 'gpt-6.3-astra')
    await s1.flush()

    const s2 = new SessionStore(dir)
    await s2.load()
    expect(s2.get('ses-1')?.threadId).toBe('thr-99')
    expect(s2.get('ses-1')?.model).toBe('gpt-6.3-astra')
  })
})
