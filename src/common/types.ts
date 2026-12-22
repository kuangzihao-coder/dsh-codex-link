/**
 * Shared contracts between host service, HTTP routes, and browser console.
 * Keep this file strictly free of Node.js or DOM runtime imports.
 * @module dsh-codex-link/common/types
 */

export type ApprovalMode = 'never' | 'on-request' | 'untrusted'
export type SandboxMode = 'danger-full-access' | 'workspace-write' | 'read-only'
export type TransportMode = 'app-server' | 'exec'
export type TrimMethod = 'head' | 'tail' | 'both'

export type PoolRoutingPolicy = 'manual_order' | 'highest_quota' | 'expiry_first' | 'round_robin'
export type ApiKeyFallbackMode = 'after_chatgpt' | 'mixed_order'
export type CooldownKind = 'rate_limit' | 'auth' | 'tos' | 'error'
export type AccountLoginMode = 'device' | 'oauth' | 'apiKey' | 'importAuthJson' | 'linkDir'

export interface HandoffConfig {
  enabled: boolean
  preferNativeResume: boolean
  fallbackToExcerpt: boolean
  includeUser: boolean
  includeAssistant: boolean
  maxTurns: number
  maxChars: number
  maxUserChars: number
  maxAssistantChars: number
  trim: TrimMethod
}

export interface RuntimeConfig {
  enabled: boolean
  codexBin: string
  codexHome: string
  proxyUrl: string
  approvalPolicy: ApprovalMode
  sandboxMode: SandboxMode
  transportMode: TransportMode
  addDirs: string[]
  selectedModels: string[]
  contextWindowMode: 'default' | 'extended'
  defaultEffort: string
  allowAuxiliary: boolean
  auxiliaryModel: string
  showHeaderBadge: boolean
  showHeaderQuota: boolean
  enableToolView: boolean
  slashCommandsEnabled: boolean
  quotaPollIntervalMs: number
  lowQuotaThreshold: number
  handoff: HandoffConfig
  /** Phase 2: multi-account pool scheduling & ecosystem sync */
  poolPolicy: PoolRoutingPolicy
  autoFailover: boolean
  autoSwitchBelowPercent: number
  apiKeyFallback: ApiKeyFallbackMode
  syncAccountCustomizations: boolean
}

export const DEFAULT_HANDOFF_CONFIG: HandoffConfig = {
  enabled: true,
  preferNativeResume: true,
  fallbackToExcerpt: true,
  includeUser: true,
  includeAssistant: true,
  maxTurns: 20,
  maxChars: 12_000,
  maxUserChars: 2_000,
  maxAssistantChars: 3_000,
  trim: 'both',
}

export const DEFAULT_RUNTIME_CONFIG: RuntimeConfig = {
  enabled: true,
  codexBin: '',
  codexHome: '',
  proxyUrl: '',
  approvalPolicy: 'never',
  sandboxMode: 'workspace-write',
  transportMode: 'app-server',
  addDirs: [],
  selectedModels: [],
  contextWindowMode: 'default',
  defaultEffort: 'auto',
  allowAuxiliary: true,
  auxiliaryModel: '',
  showHeaderBadge: true,
  showHeaderQuota: true,
  enableToolView: true,
  slashCommandsEnabled: true,
  quotaPollIntervalMs: 15 * 60 * 1000,
  lowQuotaThreshold: 20,
  handoff: { ...DEFAULT_HANDOFF_CONFIG },
  poolPolicy: 'manual_order',
  autoFailover: true,
  autoSwitchBelowPercent: 0,
  apiKeyFallback: 'after_chatgpt',
  syncAccountCustomizations: true,
}

export interface QuotaWindow {
  /** Remaining percentage (0-100). */
  remainingPercent: number
  /** Used percentage (0-100). */
  usedPercent: number
  /** Duration in minutes (300 = 5h, 10080 = 7d). */
  windowMinutes: number
  /** Unix epoch in seconds (or null if unavailable). */
  resetsAtSec: number | null
}

export interface QuotaCredits {
  hasCredits: boolean
  unlimited: boolean
  balance: string | null
}

export interface QuotaSnapshot {
  fetchedAtMs: number
  source: 'rpc' | 'push' | 'none'
  fiveHours: QuotaWindow | null
  weekly: QuotaWindow | null
  credits: QuotaCredits | null
  planType: string | null
  ordinaryUsageAllowed: boolean
  rateLimitReached: boolean
  error: string | null
}

export interface AccountInfo {
  authenticated: boolean
  type: 'chatgpt' | 'apiKey' | 'other' | 'none'
  emailMasked: string | null
  planType: string | null
  workspaceName: string | null
  codexHome: string | null
  error: string | null
}

export interface AccountUsageStats {
  requests: number
  failures: number
  lastUsedAtMs: number | null
  lastSuccessAtMs: number | null
}

export interface AccountProcessSnapshot {
  accountId: string
  alias: string
  running: boolean
  pid: number | null
  version: string | null
  codexHome: string | null
  startedAtMs: number | null
  activeSessions: number
  lastError: string | null
}

export interface PoolAccountView {
  id: string
  alias: string
  isPrimary: boolean
  managedSandbox: boolean
  codexHome: string
  proxyUrl: string
  enabled: boolean
  order: number
  isActive: boolean
  isPredictedNext: boolean
  account: AccountInfo
  quota: QuotaSnapshot
  cooldownUntilMs: number | null
  cooldownReason: string | null
  cooldownKind: CooldownKind | null
  authRequired: boolean
  tosQuarantined: boolean
  stats: AccountUsageStats
  runtime: {
    running: boolean
    pid: number | null
    activeSessions: number
    lastError: string | null
  }
}

export interface AccountPoolSnapshot {
  activeAccountId: string
  predictedNextAccountId: string | null
  policy: PoolRoutingPolicy
  autoFailover: boolean
  totalCount: number
  enabledCount: number
  healthyCount: number
  accounts: PoolAccountView[]
  lastFailover: {
    atMs: number
    fromAccountId: string
    toAccountId: string
    reason: string
  } | null
}

export interface LoginSessionView {
  accountId: string
  loginId: string
  mode: 'device' | 'oauth'
  status: 'pending' | 'completed' | 'failed' | 'canceled'
  verificationUrl?: string
  userCode?: string
  authUrl?: string
  startedAtMs: number
  completedAtMs?: number
  error?: string | null
}

export interface EcosystemSyncResult {
  syncedAtMs: number
  sourceHome: string
  targetCount: number
  syncedCount: number
  skillsCopied: number
  pluginsCopied: number
  configCopied: boolean
  details: {
    accountId: string
    alias: string
    ok: boolean
    skillsCopied: number
    pluginsCopied: number
    configCopied: boolean
    error?: string
  }[]
}

export interface ContextLimits {
  /** Nominal defaults from the Codex catalog, never overwritten by usage. */
  contextWindow: number | null
  maxContextWindow: number | null
  effectiveContextWindowPercent: number | null
}

export interface CodexModelEntry extends ContextLimits {
  id: string
  model: string
  displayName: string
  description: string
  isDefault: boolean
  officialContextWindow: number | null
  observedContextWindow: number | null
  efforts: string[]
  defaultEffort: string
  supportsImages: boolean
  hidden: boolean
}

export interface RuntimeProcessInfo {
  transport: TransportMode
  running: boolean
  pid: number | null
  version: string | null
  codexBin: string
  codexHome: string | null
  startedAtMs: number | null
  activeSessions: number
  lastError: string | null
  processes?: AccountProcessSnapshot[]
}

export interface McpServerSummary {
  name: string
  status: string
  toolCount: number
}

export interface SkillSummary {
  name: string
  description: string
  scope: string
}

export interface PluginSummary {
  id: string
  name: string
  marketplace: string
  installed: boolean
}

export interface EcosystemSnapshot {
  fetchedAtMs: number
  mcpServers: McpServerSummary[]
  skills: SkillSummary[]
  plugins: PluginSummary[]
  error: string | null
  lastSync?: EcosystemSyncResult | null
}

export interface SessionStatsSnapshot {
  sessionId: string
  accountId: string | null
  threadId: string | null
  model: string | null
  effort: string | null
  running: boolean
  threadTotalTokens: number | null
  lastUsage: {
    inputTokens: number
    cacheReadTokens: number
    cacheWriteTokens: number
    outputTokens: number
    reasoningTokens: number
    totalTokens: number
    contextWindow: number | null
  } | null
}

export interface StatusPayload {
  pluginVersion: string
  providerId: string
  health: 'ready' | 'warn' | 'error'
  healthReason: string | null
  config: RuntimeConfig
  account: AccountInfo
  quota: QuotaSnapshot
  pool: AccountPoolSnapshot
  activeLogins: LoginSessionView[]
  models: CodexModelEntry[]
  runtime: RuntimeProcessInfo
  ecosystem: EcosystemSnapshot | null
}

export type ToolCardKind = 'terminal' | 'diff' | 'read' | 'search' | 'mcp' | 'web' | 'plan' | 'subagent' | 'generic'

export interface CodexFileDiff {
  path: string
  kind: 'add' | 'delete' | 'update' | 'move' | 'other'
  diff: string
}

export interface CodexToolPayload {
  callKey: string
  kind: ToolCardKind
  tool: string
  title: string
  command?: string
  cwd?: string
  path?: string
  query?: string
  server?: string
  diffs?: CodexFileDiff[]
  input?: unknown
}

export interface CodexToolResultPayload {
  text: string
  exitCode?: number | null
  durationMs?: number | null
  diffs?: CodexFileDiff[]
  failed?: boolean
}
