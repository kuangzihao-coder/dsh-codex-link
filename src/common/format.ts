/**
 * Pure formatting and validation helpers shared by host and client.
 * @module dsh-codex-link/common/format
 */

import { DEFAULT_HANDOFF_CONFIG, DEFAULT_RUNTIME_CONFIG } from './types.ts'
import type {
  ApiKeyFallbackMode,
  ApprovalMode,
  HandoffConfig,
  PoolRoutingPolicy,
  RuntimeConfig,
  SandboxMode,
  TransportMode,
  TrimMethod,
} from './types.ts'

const APPROVAL_MODES: ReadonlySet<string> = new Set(['never', 'on-request', 'untrusted'])
const SANDBOX_MODES: ReadonlySet<string> = new Set(['danger-full-access', 'workspace-write', 'read-only'])
const TRANSPORT_MODES: ReadonlySet<string> = new Set(['app-server', 'exec'])
const TRIM_METHODS: ReadonlySet<string> = new Set(['head', 'tail', 'both'])
const POOL_POLICIES: ReadonlySet<string> = new Set(['manual_order', 'highest_quota', 'expiry_first', 'round_robin'])
const API_KEY_FALLBACK_MODES: ReadonlySet<string> = new Set(['after_chatgpt', 'mixed_order'])

export function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.round(n)))
}

export function maskEmail(email: string | null | undefined): string | null {
  if (!email || typeof email !== 'string') return null
  const trimmed = email.trim()
  const at = trimmed.indexOf('@')
  if (at <= 0) return trimmed
  const local = trimmed.slice(0, at)
  const domain = trimmed.slice(at + 1)
  if (local.length <= 2) return `${local[0] ?? '*'}***@${domain}`
  return `${local.slice(0, 2)}***${local.slice(-1)}@${domain}`
}

export function normalizeHandoffConfig(raw: unknown, base: HandoffConfig = DEFAULT_HANDOFF_CONFIG): HandoffConfig {
  const obj = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {}
  const trim = typeof obj.trim === 'string' && TRIM_METHODS.has(obj.trim) ? (obj.trim as TrimMethod) : base.trim
  return {
    enabled: typeof obj.enabled === 'boolean' ? obj.enabled : base.enabled,
    preferNativeResume:
      typeof obj.preferNativeResume === 'boolean' ? obj.preferNativeResume : base.preferNativeResume,
    fallbackToExcerpt: typeof obj.fallbackToExcerpt === 'boolean' ? obj.fallbackToExcerpt : base.fallbackToExcerpt,
    includeUser: typeof obj.includeUser === 'boolean' ? obj.includeUser : base.includeUser,
    includeAssistant: typeof obj.includeAssistant === 'boolean' ? obj.includeAssistant : base.includeAssistant,
    maxTurns: clampInt(obj.maxTurns, base.maxTurns, 1, 500),
    maxChars: clampInt(obj.maxChars, base.maxChars, 256, 200_000),
    maxUserChars: clampInt(obj.maxUserChars, base.maxUserChars, 64, 100_000),
    maxAssistantChars: clampInt(obj.maxAssistantChars, base.maxAssistantChars, 64, 100_000),
    trim,
  }
}

function normalizeStringList(raw: unknown, fallback: string[]): string[] {
  if (!Array.isArray(raw)) return [...fallback]
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const t = item.trim()
    if (t && !seen.has(t)) {
      seen.add(t)
      out.push(t)
    }
  }
  return out
}

export function mergeRuntimeConfig(base: RuntimeConfig, patch: unknown): RuntimeConfig {
  const obj = typeof patch === 'object' && patch !== null ? (patch as Record<string, unknown>) : {}
  const approvalPolicy =
    typeof obj.approvalPolicy === 'string' && APPROVAL_MODES.has(obj.approvalPolicy)
      ? (obj.approvalPolicy as ApprovalMode)
      : base.approvalPolicy
  const sandboxMode =
    typeof obj.sandboxMode === 'string' && SANDBOX_MODES.has(obj.sandboxMode)
      ? (obj.sandboxMode as SandboxMode)
      : base.sandboxMode
  const transportMode =
    typeof obj.transportMode === 'string' && TRANSPORT_MODES.has(obj.transportMode)
      ? (obj.transportMode as TransportMode)
      : base.transportMode
  const poolPolicy =
    typeof obj.poolPolicy === 'string' && POOL_POLICIES.has(obj.poolPolicy)
      ? (obj.poolPolicy as PoolRoutingPolicy)
      : base.poolPolicy
  const apiKeyFallback =
    typeof obj.apiKeyFallback === 'string' && API_KEY_FALLBACK_MODES.has(obj.apiKeyFallback)
      ? (obj.apiKeyFallback as ApiKeyFallbackMode)
      : base.apiKeyFallback
  const enabledVal =
    typeof obj.enabled === 'boolean'
      ? obj.enabled
      : typeof obj.enabled === 'string'
        ? obj.enabled.toLowerCase() !== 'false' && obj.enabled !== '0'
        : base.enabled

  return {
    enabled: enabledVal,
    codexBin: typeof obj.codexBin === 'string' ? obj.codexBin.trim() : base.codexBin,
    codexHome: typeof obj.codexHome === 'string' ? obj.codexHome.trim() : base.codexHome,
    proxyUrl: typeof obj.proxyUrl === 'string' ? obj.proxyUrl.trim() : base.proxyUrl,
    approvalPolicy,
    sandboxMode,
    transportMode,
    addDirs: obj.addDirs !== undefined ? normalizeStringList(obj.addDirs, base.addDirs) : [...base.addDirs],
    selectedModels:
      obj.selectedModels !== undefined
        ? normalizeStringList(obj.selectedModels, base.selectedModels)
        : [...base.selectedModels],
    contextWindowMode:
      obj.contextWindowMode === 'default' || obj.contextWindowMode === 'extended'
        ? obj.contextWindowMode
        : base.contextWindowMode,
    defaultEffort: typeof obj.defaultEffort === 'string' && obj.defaultEffort.trim() ? obj.defaultEffort.trim() : base.defaultEffort,
    allowAuxiliary: typeof obj.allowAuxiliary === 'boolean' ? obj.allowAuxiliary : base.allowAuxiliary,
    auxiliaryModel: typeof obj.auxiliaryModel === 'string' ? obj.auxiliaryModel.trim() : base.auxiliaryModel,
    showHeaderBadge: typeof obj.showHeaderBadge === 'boolean' ? obj.showHeaderBadge : base.showHeaderBadge,
    showHeaderQuota: typeof obj.showHeaderQuota === 'boolean' ? obj.showHeaderQuota : base.showHeaderQuota,
    enableToolView: typeof obj.enableToolView === 'boolean' ? obj.enableToolView : base.enableToolView,
    slashCommandsEnabled:
      typeof obj.slashCommandsEnabled === 'boolean' ? obj.slashCommandsEnabled : base.slashCommandsEnabled,
    quotaPollIntervalMs: clampInt(obj.quotaPollIntervalMs, base.quotaPollIntervalMs, 0, 24 * 60 * 60 * 1000),
    lowQuotaThreshold: clampInt(obj.lowQuotaThreshold, base.lowQuotaThreshold, 0, 90),
    handoff: obj.handoff !== undefined ? normalizeHandoffConfig(obj.handoff, base.handoff) : { ...base.handoff },
    poolPolicy,
    autoFailover: typeof obj.autoFailover === 'boolean' ? obj.autoFailover : base.autoFailover,
    autoSwitchBelowPercent: clampInt(obj.autoSwitchBelowPercent, base.autoSwitchBelowPercent, 0, 50),
    apiKeyFallback,
    syncAccountCustomizations:
      typeof obj.syncAccountCustomizations === 'boolean'
        ? obj.syncAccountCustomizations
        : base.syncAccountCustomizations,
  }
}

export function defaultRuntimeConfig(): RuntimeConfig {
  return {
    ...DEFAULT_RUNTIME_CONFIG,
    addDirs: [...DEFAULT_RUNTIME_CONFIG.addDirs],
    selectedModels: [...DEFAULT_RUNTIME_CONFIG.selectedModels],
    handoff: { ...DEFAULT_HANDOFF_CONFIG },
  }
}

export function formatResetCountdown(resetsAtSec: number | null, nowMs = Date.now()): string {
  if (resetsAtSec == null || !Number.isFinite(resetsAtSec) || resetsAtSec <= 0) return '未知'
  const resetMs = resetsAtSec > 1e12 ? resetsAtSec : resetsAtSec * 1000
  const date = new Date(resetMs)
  const pad = (n: number) => String(n).padStart(2, '0')
  const sameDay =
    date.getFullYear() === new Date(nowMs).getFullYear() &&
    date.getMonth() === new Date(nowMs).getMonth() &&
    date.getDate() === new Date(nowMs).getDate()
  const stamp = sameDay
    ? `${pad(date.getHours())}:${pad(date.getMinutes())}`
    : `${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`

  const diffMs = resetMs - nowMs
  if (diffMs <= 0) return `${stamp} (即将重置)`
  const totalMin = Math.ceil(diffMs / 60_000)
  const days = Math.floor(totalMin / (60 * 24))
  const hours = Math.floor((totalMin % (60 * 24)) / 60)
  const mins = totalMin % 60
  if (days > 0) return `${stamp} (${days}天 ${hours}小时)`
  if (hours > 0) return `${stamp} (${hours}小时 ${mins}分钟)`
  return `${stamp} (${mins}分钟)`
}

export function formatRemainingDuration(untilMs: number | null, nowMs = Date.now()): string {
  if (untilMs == null || !Number.isFinite(untilMs) || untilMs <= nowMs) return '即将恢复'
  const totalSec = Math.ceil((untilMs - nowMs) / 1000)
  if (totalSec < 60) return `${totalSec}秒`
  const totalMin = Math.ceil(totalSec / 60)
  const days = Math.floor(totalMin / (60 * 24))
  const hours = Math.floor((totalMin % (60 * 24)) / 60)
  const mins = totalMin % 60
  if (days > 0) return `${days}天 ${hours}小时`
  if (hours > 0) return `${hours}小时 ${mins}分钟`
  return `${mins}分钟`
}

export function formatTokensShort(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '0'
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 1 : 2)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 100_000 ? 0 : 1)}K`
  return String(Math.round(n))
}
