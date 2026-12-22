/**
 * Shared constants across host and browser bundles.
 * @module dsh-codex-link/common/constants
 */

export const PLUGIN_NAME = 'dsh-codex-link'
export const PROVIDER_ID = 'codex-link'
export const TOOL_NAME = 'codex_tool'
export const ROUTE_PREFIX = '/plugins/codex-link'
export const DATA_DIR_NAME = 'codex-link'
export const SETTINGS_SECTION_ID = 'codex-link'
export const HEADER_BADGE_SLOT_ID = 'codex-link-status'
export const TOOL_VIEW_SLOT_ID = 'codex-tool-view'
export const PRIMARY_ACCOUNT_ID = 'primary'

export const DEFAULT_CONTEXT_WINDOW = 272_000
export const DEFAULT_START_TIMEOUT_MS = 30_000
export const DEFAULT_RPC_TIMEOUT_MS = 60_000
export const DEFAULT_QUOTA_POLL_MS = 15 * 60 * 1000 // 15 minutes
export const DEFAULT_MEDIA_TTL_MS = 24 * 60 * 60 * 1000
export const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 30 * 60 * 1000 // 30 minutes fallback if reset time unknown
export const DEFAULT_ERROR_COOLDOWN_MS = 2 * 60 * 1000 // 2 minutes for transient account errors
export const DEFAULT_IDLE_RPC_TTL_MS = 15 * 60 * 1000 // 15 minutes for standby non-active account daemons

export const LOW_QUOTA_WARNING_THRESHOLD = 20

export const EFFORT_LABELS: Record<string, string> = {
  auto: '自动',
  minimal: '极简',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '超高',
  max: '最大',
  ultra: '极致',
  persistent: '持续深度',
}
