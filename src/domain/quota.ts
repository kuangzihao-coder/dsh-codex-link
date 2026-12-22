/**
 * Account info & 5h/weekly rate-limit quota tracker across the multi-account pool.
 * Combines on-demand RPC reads (`account/read`, `account/rateLimits/read`),
 * real-time server pushes (`account/rateLimits/updated`), and optional periodic polling.
 * @module dsh-codex-link/domain/quota
 */

import { maskEmail } from '../common/format.ts'
import type { AccountInfo, QuotaCredits, QuotaSnapshot, QuotaWindow, RuntimeConfig } from '../common/types.ts'
import type { AccountPool } from './account-pool.ts'

const FIVE_HOURS_MIN = 5 * 60
const WEEK_MIN = 7 * 24 * 60
const MAX_CONCURRENT_REFRESH = 3

function asRecord(v: unknown): Record<string, unknown> {
  return typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {}
}

function parseWindow(raw: unknown): QuotaWindow | null {
  const r = asRecord(raw)
  const used = r.usedPercent
  const mins = r.windowDurationMins
  if (typeof used !== 'number' || !Number.isFinite(used) || used < 0) return null
  if (typeof mins !== 'number' || !Number.isFinite(mins) || mins <= 0) return null
  const clampedUsed = Math.max(0, Math.min(100, Math.round(used)))
  const rawReset = r.resetsAt
  const resetsAtSec =
    typeof rawReset === 'number' && Number.isFinite(rawReset) && rawReset > 0
      ? rawReset > 1e12
        ? Math.floor(rawReset / 1000)
        : Math.floor(rawReset)
      : null
  return {
    usedPercent: clampedUsed,
    remainingPercent: Math.max(0, 100 - clampedUsed),
    windowMinutes: Math.round(mins),
    resetsAtSec,
  }
}

export function parseRateLimitsSnapshot(raw: unknown, source: 'rpc' | 'push'): QuotaSnapshot {
  const obj = asRecord(raw)
  const byId = asRecord(obj.rateLimitsByLimitId)
  const bucket = asRecord(byId.codex ?? obj.rateLimits ?? obj)
  const candidates = [parseWindow(bucket.primary), parseWindow(bucket.secondary)].filter(
    (w): w is QuotaWindow => w !== null,
  )

  const fiveHours =
    candidates.find((w) => w.windowMinutes === FIVE_HOURS_MIN) ??
    candidates.find((w) => w.windowMinutes <= 600) ??
    null
  const weekly =
    candidates.find((w) => w.windowMinutes === WEEK_MIN) ??
    candidates.find((w) => w.windowMinutes >= 1440) ??
    null

  let credits: QuotaCredits | null = null
  if (typeof bucket.credits === 'object' && bucket.credits !== null) {
    const c = asRecord(bucket.credits)
    credits = {
      hasCredits: c.hasCredits === true,
      unlimited: c.unlimited === true,
      balance: typeof c.balance === 'string' ? c.balance : typeof c.balance === 'number' ? String(c.balance) : null,
    }
  }

  const planType = typeof bucket.planType === 'string' ? bucket.planType : null
  const ordinaryUsageAllowed = obj.ordinaryUsageAllowed !== false
  const rateLimitReached = bucket.rateLimitReachedType != null || !ordinaryUsageAllowed

  return {
    fetchedAtMs: Date.now(),
    source,
    fiveHours,
    weekly,
    credits,
    planType,
    ordinaryUsageAllowed,
    rateLimitReached,
    error: null,
  }
}

export function parseAccountResponse(raw: unknown, codexHome: string | null): AccountInfo {
  const obj = asRecord(raw)
  const acc = obj.account
  if (typeof acc !== 'object' || acc === null) {
    return {
      authenticated: false,
      type: 'none',
      emailMasked: null,
      planType: null,
      workspaceName: null,
      codexHome,
      error: obj.requiresOpenaiAuth === true ? '尚未登录 Codex，可在控制台发起设备码登录或导入凭据' : null,
    }
  }
  const rec = asRecord(acc)
  const t = rec.type
  if (t === 'chatgpt') {
    return {
      authenticated: true,
      type: 'chatgpt',
      emailMasked: maskEmail(typeof rec.email === 'string' ? rec.email : null),
      planType: typeof rec.planType === 'string' ? rec.planType : null,
      workspaceName: typeof rec.workspaceName === 'string' ? rec.workspaceName : null,
      codexHome,
      error: null,
    }
  }
  if (t === 'apiKey') {
    return {
      authenticated: true,
      type: 'apiKey',
      emailMasked: null,
      planType: 'API Key',
      workspaceName: null,
      codexHome,
      error: null,
    }
  }
  return {
    authenticated: true,
    type: 'other',
    emailMasked: null,
    planType: typeof t === 'string' ? t : null,
    workspaceName: null,
    codexHome,
    error: null,
  }
}

export function emptyQuotaSnapshot(error: string | null = null): QuotaSnapshot {
  return {
    fetchedAtMs: 0,
    source: 'none',
    fiveHours: null,
    weekly: null,
    credits: null,
    planType: null,
    ordinaryUsageAllowed: true,
    rateLimitReached: false,
    error,
  }
}

export function emptyAccountInfo(codexHome: string | null = null): AccountInfo {
  return {
    authenticated: false,
    type: 'none',
    emailMasked: null,
    planType: null,
    workspaceName: null,
    codexHome,
    error: null,
  }
}

export interface QuotaServiceDeps {
  readonly pool: AccountPool
  readonly callRpc: <T>(accountId: string, method: string, params?: unknown) => Promise<T>
  readonly getConfig: () => RuntimeConfig
  readonly isAnyTurnActive: () => boolean
  readonly isAccountTurnActive?: (accountId: string) => boolean
}

export class QuotaService {
  private readonly inFlightByAccount = new Map<string, Promise<{ account: AccountInfo; quota: QuotaSnapshot }>>()
  private pollTimer: NodeJS.Timeout | null = null

  constructor(private readonly deps: QuotaServiceDeps) {}

  get account(): AccountInfo {
    const active = this.deps.pool.getActive()
    return { ...active.account, codexHome: this.deps.pool.resolveCodexHome(active.id) }
  }

  get quota(): QuotaSnapshot {
    return this.deps.pool.getActive().quota
  }

  applyPushUpdate(accountId: string, params: unknown): void {
    const parsed = parseRateLimitsSnapshot(params, 'push')
    if (parsed.fiveHours || parsed.weekly || parsed.rateLimitReached) {
      this.deps.pool.updateAccountQuota(accountId, parsed)
    }
  }

  async refresh(force = false): Promise<{ account: AccountInfo; quota: QuotaSnapshot }> {
    return this.refreshAccount(this.deps.pool.activeAccountId, force)
  }

  async refreshAccount(accountId: string, force = false): Promise<{ account: AccountInfo; quota: QuotaSnapshot }> {
    const rec = this.deps.pool.get(accountId)
    if (!rec) {
      return { account: emptyAccountInfo(null), quota: emptyQuotaSnapshot('账号不存在') }
    }
    if (!force && rec.quota.fetchedAtMs > 0 && Date.now() - rec.quota.fetchedAtMs < 15_000) {
      return { account: rec.account, quota: rec.quota }
    }
    const existing = this.inFlightByAccount.get(accountId)
    if (existing) return existing

    const job = (async () => {
      const codexHome = this.deps.pool.resolveCodexHome(accountId)
      let accountInfo = rec.account
      let explicitUnauth = false
      try {
        const accRaw = await this.deps.callRpc<unknown>(accountId, 'account/read', {})
        const parsed = parseAccountResponse(accRaw, codexHome)
        const rawObj = asRecord(accRaw)
        explicitUnauth = !parsed.authenticated && rawObj.requiresOpenaiAuth === true
        accountInfo = parsed
        this.deps.pool.updateAccountIdentity(accountId, accountInfo, explicitUnauth)
      } catch (err) {
        // Jitter-safe: transient RPC/network error records error text without flipping authRequired=true
        accountInfo = {
          ...rec.account,
          codexHome,
          error: err instanceof Error ? err.message : String(err),
        }
        this.deps.pool.updateAccountIdentity(accountId, accountInfo, false)
      }

      let quotaSnap = rec.quota
      if (accountInfo.authenticated && accountInfo.type === 'chatgpt') {
        try {
          const limRaw = await this.deps.callRpc<unknown>(accountId, 'account/rateLimits/read')
          quotaSnap = parseRateLimitsSnapshot(limRaw, 'rpc')
          this.deps.pool.updateAccountQuota(accountId, quotaSnap)
        } catch (err) {
          quotaSnap = {
            ...rec.quota,
            fetchedAtMs: Date.now(),
            error: err instanceof Error ? err.message : String(err),
          }
          this.deps.pool.updateAccountQuota(accountId, quotaSnap)
        }
      } else if (accountInfo.type === 'apiKey') {
        quotaSnap = {
          ...emptyQuotaSnapshot('当前使用 OpenAI API Key，按量计费无 5h/周订阅窗口限制'),
          fetchedAtMs: Date.now(),
          planType: 'API Key',
        }
        this.deps.pool.updateAccountQuota(accountId, quotaSnap)
      } else {
        quotaSnap = {
          ...emptyQuotaSnapshot(accountInfo.error ?? '未登录 ChatGPT 订阅账号'),
          fetchedAtMs: Date.now(),
        }
        this.deps.pool.updateAccountQuota(accountId, quotaSnap)
      }

      return { account: accountInfo, quota: quotaSnap }
    })().finally(() => {
      this.inFlightByAccount.delete(accountId)
    })

    this.inFlightByAccount.set(accountId, job)
    return job
  }

  /** Refreshes all enabled accounts in the pool with bounded concurrency. */
  async refreshAll(force = false): Promise<void> {
    const targets = this.deps.pool
      .list()
      .filter((a) => a.enabled && !(this.deps.isAccountTurnActive?.(a.id) ?? false))
      .map((a) => a.id)

    const queue = [...targets]
    const workers: Promise<void>[] = []
    for (let i = 0; i < Math.min(MAX_CONCURRENT_REFRESH, queue.length); i++) {
      workers.push(
        (async () => {
          while (queue.length > 0) {
            const id = queue.shift()
            if (!id) break
            await this.refreshAccount(id, force).catch(() => {})
          }
        })(),
      )
    }
    await Promise.allSettled(workers)
  }

  startPolling(): void {
    this.stopPolling()
    const interval = this.deps.getConfig().quotaPollIntervalMs
    if (interval <= 0) return
    const clamped = Math.max(60_000, interval)
    this.pollTimer = setInterval(() => {
      // Avoid interrupting active turns, matching dsh-agy-link behavior
      if (this.deps.isAnyTurnActive()) return
      void this.refreshAll(true)
    }, clamped)
    this.pollTimer.unref?.()
  }

  stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }
  }
}
