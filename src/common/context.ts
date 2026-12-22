import type { ContextLimits, RuntimeConfig } from './types.ts'

type WindowMode = RuntimeConfig['contextWindowMode']

/** Display-only API specifications. Never send these values to Codex.
 * https://developers.openai.com/api/docs/models/{model-id} (2026-12-15)
 */
const api1050k = new Set([
  'gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6.1-sol',
  'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-luna',
])

export function officialContextWindow(id: string): number | null {
  return api1050k.has(id) ? 1_050_000 : null
}

export function windowOverride(limits: ContextLimits, mode: WindowMode): number | undefined {
  const { contextWindow, maxContextWindow } = limits
  if (mode !== 'extended' || !contextWindow || !maxContextWindow || maxContextWindow <= contextWindow) return
  return maxContextWindow
}

export function estimatedWindow(limits: ContextLimits, mode: WindowMode): number | null {
  const requested = windowOverride(limits, mode) ?? limits.contextWindow
  const percent = limits.effectiveContextWindowPercent
  return requested && percent ? Math.floor((requested * percent) / 100) : null
}

export function formatWindow(tokens: number | null): string {
  if (!tokens) return '—'
  return tokens % 100 === 0 ? (tokens / 1000).toLocaleString('en-US') + 'K' : tokens.toLocaleString('en-US')
}
